/** health.ts — GET /health, GET /version, GET /diagnostics, and POST /debug/clear-caches routes */
import { type Router } from "express";
import fs from "fs";
import path from "path";
import { AuditLogger, sendError, safeCompare, readGeminiSession } from "../utils.ts";
import { clearAllCaches, defaultCacheRegistry } from "../services/infra/cache.ts";
import { getConfiguredGeminiModels, isGeminiApiKeyPlaceholder } from "../services/llm/gemini.ts";
import { adapterRegistry } from "../services/external-api/adapters/service-adapters.ts";
import type { HealthStatus } from "../services/external-api/adapters/types.ts";
import {
  checkVariantValidatorHealth,
  type VariantValidatorHealth,
} from "../services/translation/variant-validator.ts";
import { CONFIG } from "../config.ts";
import { checkP2RankCapability } from "../services/structure/pocket/index.ts";
import { withP2RankSelfTest } from "../services/infra/host-probe.ts";
import { resolveAlphaGenomeAccess } from "../services/external-api/alphagenome-bridge.ts";
import { resolveFoldxReadiness } from "../services/stability/foldx/readiness.ts";
import { hasOnlineFoldxAgent } from "../services/infra/agent-registry.ts";
import { getFoldxCacheDir } from "../services/stability/foldx/cache.ts";
import { inspectLocalDbnsfpFileForPublic } from "../services/prediction/dbnsfp_local.ts";
import { getShadowTierStats } from "../services/translation/shadow-tiers.ts";
import { getCoreTelemetrySummary } from "../services/infra/observability-telemetry.ts";
import { requireSignInWhenAccountsOn } from "../auth/middleware.ts";
import { inspectRaspIndexFile, hasLoaderVerifiedRaspIndex } from "../services/stability/energy-models.ts";

/**
 * The probe's shape is DERIVED from the probe, never re-declared. A hand-written copy silently
 * swallows any field added to the real thing, which is exactly how a `verdict` field would go
 * missing from the response type while being present at runtime.
 */
export type FallbackProbe = (signal?: AbortSignal) => Promise<VariantValidatorHealth>;

type FallbackVerdict = Awaited<ReturnType<FallbackProbe>>;

/** A verdict is refreshed after this long, but stays displayable for longer. */
const FALLBACK_VERDICT_REFRESH_MS = 20_000;
/** Past this, a stale verdict is worse than none: it would claim coverage that may be gone. */
const FALLBACK_VERDICT_MAX_AGE_MS = 120_000;

/**
 * Hard wall-clock ceiling for one probe attempt.
 *
 * Must exceed the transport timeout, because the transport timer is cleared as soon as
 * response headers arrive: it bounds time-to-headers, not the body read. This signal is what
 * actually bounds the probe, and it is also what stops a provider that sends headers and then
 * stalls from leaving the promise — and therefore the single-flight slot — pending forever.
 *
 * Exported so the diagnostics test can express "the endpoint did not WAIT for the probe" in terms
 * of this budget instead of a magic wall-clock literal, which drifted into flakiness: a 2000ms
 * bound failed at 2068ms on a loaded CI runner while the guarded behaviour was correct.
 */
export const FALLBACK_PROBE_HARD_CAP_MS = 25_000;

/**
 * Independent watchdog on the in-flight slot.
 *
 * `AbortSignal.timeout` should make a probe always settle, so this is defence in depth: if a
 * probe is somehow still pending long past its cap, the slot is released rather than wedging
 * the feature for the lifetime of the process. Before this existed, a permanently-pending
 * probe meant `currentFallbackVerdict()` returned null forever, silently and with no log.
 */
const FALLBACK_PROBE_WATCHDOG_MS = 40_000;

let fallbackVerdict: { result: FallbackVerdict; at: number } | null = null;
let fallbackProbeInFlight: Promise<void> | null = null;
let fallbackProbeStartedAt = 0;

/**
 * Test hook: the verdict cache is process-global, so suites must be able to clear it.
 *
 * Clears, but deliberately does NOT cancel a pending probe — a cleared slot plus an
 * in-flight probe means the next call may start a second probe. That only matters to tests,
 * which call this between cases; production never calls it.
 */
export function resetFallbackVerdictCacheForTests(): void {
  fallbackVerdict = null;
  fallbackProbeInFlight = null;
  fallbackProbeStartedAt = 0;
}

/**
 * Latest known fallback verdict, refreshing in the background.
 *
 * DELIBERATELY SYNCHRONOUS AND NEVER AWAITED BY THE REQUEST PATH. The first implementation
 * awaited the probe, which was wrong: `/diagnostics` is a general health poll that fans out to
 * ~10 services, and making it wait on an eleventh — one that only matters when the primary is
 * already down, and that a blackholed network holds open for the full timeout — took the
 * endpoint from instant to multi-second in exactly the outage it exists to describe. So the
 * probe runs off to the side and the response carries whatever verdict is already known.
 *
 * The returned verdict carries `ageMs`; the caller decides whether an old verdict is still
 * worth showing. The client issues bounded follow-up fetches, which is what makes the answer
 * appear without the user refreshing.
 */
export function currentFallbackVerdict(): (FallbackVerdict & { ageMs: number }) | null {
  const now = Date.now();

  // Release a slot that has outlived every reasonable bound. Without this the single-flight
  // guard is a permanent lock whenever a probe fails to settle.
  if (fallbackProbeInFlight && now - fallbackProbeStartedAt > FALLBACK_PROBE_WATCHDOG_MS) {
    console.warn(
      `[Diagnostics] Fallback probe exceeded its ${FALLBACK_PROBE_WATCHDOG_MS}ms watchdog; releasing the single-flight slot.`
    );
    fallbackProbeInFlight = null;
  }

  if (!fallbackVerdict || now - fallbackVerdict.at >= FALLBACK_VERDICT_REFRESH_MS) {
    if (!fallbackProbeInFlight) {
      fallbackProbeStartedAt = now;
      fallbackProbeInFlight = checkVariantValidatorHealth(AbortSignal.timeout(FALLBACK_PROBE_HARD_CAP_MS))
        .then((result) => {
          fallbackVerdict = { result, at: Date.now() };
        })
        // A probe that cannot even be attempted must not become an unhandled rejection; the
        // absence of a verdict is itself the reportable state.
        .catch(() => {})
        .finally(() => {
          fallbackProbeInFlight = null;
        });
    }
  }

  if (fallbackVerdict && now - fallbackVerdict.at < FALLBACK_VERDICT_MAX_AGE_MS) {
    return { ...fallbackVerdict.result, ageMs: now - fallbackVerdict.at };
  }
  return null;
}

/**
 * Attaches the coordinate-translation fallback verdict to the service-health payload.
 *
 * Coordinate resolution is a provider ladder (Ensembl VEP -> VariantValidator, see
 * services/translation/coordinate-resolver.ts). Reporting only the primary's health tells the
 * operator "coordinate translation is down" when the ladder would still answer, and says
 * nothing at all when BOTH tiers are out. The verdict is therefore attached — but only when the
 * primary has already failed, and only when one is known.
 *
 * `checkAllHealth` hands back its cache entry BY REFERENCE (15s TTL), so this copies both the
 * record and the affected entry. Attaching in place would bake the fallback into that cache and
 * leave it on display after Ensembl had already recovered.
 */
export function attachNotationFallback(
  probedHealth: Record<string, HealthStatus>,
  verdict: (FallbackVerdict & { ageMs: number }) | null
): Record<string, HealthStatus> {
  const serviceHealth: Record<string, HealthStatus> = { ...probedHealth };
  const ensemblHealth = serviceHealth.ensembl;
  if (!ensemblHealth || ensemblHealth.healthy || !verdict) {
    return serviceHealth;
  }

  serviceHealth.ensembl = {
    ...ensemblHealth,
    fallback: {
      id: "variant-validator",
      name: "VariantValidator",
      ...verdict,
      // Surfaced so the client can say how current the claim is instead of presenting an old
      // verdict as a live one. A fallback dying while the panel is open previously left
      // "Fallback Ready" on screen indefinitely.
      stale: verdict.ageMs >= FALLBACK_VERDICT_REFRESH_MS,
    },
  };
  return serviceHealth;
}

/** `server`: this server has access of its own, by a key or by an endpoint that needs none. */
export type AlphaGenomeKeySource = "server" | "none";

/**
 * Says where the AlphaGenome key comes from, so the rail can count a key the reader supplied in
 * their own browser as ready.
 *
 * The adapter reports `healthy` from server configuration alone, so a browser-only key read as
 * "Standby" even though the browser sends it on every request (`x-alphagenome-key`) and the
 * analysis uses it. This is structured on purpose: a consumer must not string-match `message`,
 * which is prose and changes with its wording.
 */
export function attachAlphaGenomeKeySource(
  probedHealth: Record<string, HealthStatus>,
  keySource: AlphaGenomeKeySource
): Record<string, HealthStatus & { keySource?: AlphaGenomeKeySource }> {
  const alphagenome = probedHealth.alphagenome;
  if (!alphagenome) return { ...probedHealth };
  return { ...probedHealth, alphagenome: { ...alphagenome, keySource } };
}

/**
 * RaSP's precomputed table, by the rule `/capabilities` uses: `ready` only once the loader has counted
 * this exact index file. An index that merely records itself as complete is `unverified`.
 */
function raspDiagnostics() {
  const verdict = inspectRaspIndexFile();
  const verified = hasLoaderVerifiedRaspIndex();
  const ready = verdict.usable && verified;
  return {
    status: ready ? "ready" : verdict.usable ? "unverified" : "unavailable",
    usable: verdict.usable,
    verified,
    rows: verdict.rows,
    proteins: verdict.proteins,
    ...(ready ? {} : { reason: verdict.usable ? "index counts unverified by loader" : (verdict.reason ?? null) }),
  };
}

export function registerHealthRoutes(apiRouter: Router): void {
  apiRouter.get("/health", (req, res) => {
    res.json({ status: "ok", timestamp: new Date().toISOString() });
  });

  apiRouter.get("/diagnostics", requireSignInWhenAccountsOn, async (req, res) => {
    const foldx = resolveFoldxReadiness({
      agentAvailable: hasOnlineFoldxAgent(req.principal?.kind === "user" ? req.principal.userId : null),
    });
    // The server's own key only: set, and not a known placeholder. A browser session is reported
    // separately, because the client reads `geminiReady` as "the server has a key".
    const geminiKey = process.env.GEMINI_API_KEY || "";
    const serverGeminiConfigured = !isGeminiApiKeyPlaceholder(geminiKey) && geminiKey.trim().length >= 10;
    const geminiModel = getConfiguredGeminiModels()[0];

    // modelServerReady: query local FastAPI sidecar health endpoint (A-6)
    //
    // `warming_up` is NOT ready. The sidecar's `/health` returns `status: "healthy"` from the
    // moment uvicorn binds, long before the weights it was spawned to load become usable, and
    // reports that window only in `state`. Counting it as ready put a green "Neural Sidecar Live"
    // on the rail for the whole ~180 s cold start while every ML-backed feature in it failed — so
    // `modelServerReady` now means "can serve", and `modelServerState` carries the three-way
    // distinction the rail needs to say "warming" rather than "up" or "down".
    //
    // `state: "ready"` only means that nothing is still loading, which is also true after every model
    // failed to load. So ready needs `model_loaded` too, the same rule as the deployment check.
    let modelServerReady = false;
    let modelServerState: "ready" | "warming_up" | "offline" = "offline";
    const offlineE2eProbes =
      (process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test") &&
      process.env.E2E_OFFLINE_PROBES === "1";
    if (!offlineE2eProbes) {
      try {
        // oxlint-disable-next-line no-restricted-globals -- health probe: must see the host's real state, even while the circuit breaker is open
        const sidecarRes = await fetch(`${CONFIG.services.sidecarBaseUrl}/health`, { signal: AbortSignal.timeout(1000) });
        if (sidecarRes.ok) {
          const data = await sidecarRes.json() as any;
          const healthy = data.status === "ok" || data.status === "healthy";
          if (healthy && data.state === "warming_up") {
            modelServerState = "warming_up";
          } else if (healthy && data.state === "ready" && data.model_loaded === true) {
            modelServerState = "ready";
            modelServerReady = true;
          }
        }
      } catch (_) {
        modelServerReady = false;
      }
    }

    const cacheDiagnostics = defaultCacheRegistry.getDiagnostics();

    const p2rankCap = withP2RankSelfTest(await checkP2RankCapability());
    let probedHealth: Record<string, HealthStatus>;
    if (offlineE2eProbes) {
      const probeTimestamp = new Date().toISOString();
      probedHealth = {};
      for (const adapter of adapterRegistry.getAll()) {
        probedHealth[adapter.id] = {
          healthy: true,
          latencyMs: 1,
          message: "Offline E2E probe",
          timestamp: probeTimestamp,
        };
      }
    } else {
      probedHealth = await adapterRegistry.checkAllHealth();
    }
    // Only consulted (and only refreshed) once the primary has actually FAILED — and only when
    // there is a primary entry to report on. The optional-chain form used to treat a missing
    // entry as a failure, spending a real outbound call whose verdict `attachNotationFallback`
    // then discarded. `currentFallbackVerdict` returns immediately; it starts a background
    // refresh rather than waiting on one.
    const ensemblDown = Boolean(probedHealth.ensembl && !probedHealth.ensembl.healthy);
    // The server's own access, by the rule the requests use: a key, or an endpoint of its own, which is
    // queried without a key when there is none. A browser key is not part of this probe; the client
    // attaches it per request, and the rail reads it from there.
    const alphagenomeAccess = resolveAlphaGenomeAccess();
    const alphagenomeKeySource: AlphaGenomeKeySource =
      alphagenomeAccess.apiKey || alphagenomeAccess.endpoint ? "server" : "none";
    const serviceHealth = attachAlphaGenomeKeySource(
      attachNotationFallback(probedHealth, ensemblDown ? currentFallbackVerdict() : null),
      alphagenomeKeySource
    );

    res.json({
      status: "ok",
      timestamp: new Date().toISOString(),
      foldxReady: foldx.ready,
      // Additive: the rail explains a FoldX that is installed but missing a piece, expired, or available via an online agent.
      foldxDetail: {
        state: foldx.state,
        binaryFound: foldx.binaryFound,
        rotabasePresent: foldx.rotabasePresent,
        box64Required: foldx.box64Required,
        box64Present: foldx.box64Present,
        buildExpiry: foldx.buildExpiry,
        buildExpired: foldx.buildExpired,
        expiring: foldx.expiring,
        daysUntilExpiry: foldx.daysUntilExpiry,
        availableViaAgent: foldx.availableViaAgent,
      },
      // Additive: whether predictor scores can be served from the local store, and which release.
      dbnsfp: inspectLocalDbnsfpFileForPublic(),
      rasp: raspDiagnostics(),
      // Candidate resolver rungs evaluated beside the live ladder; counters only, no variant data.
      resolverShadow: getShadowTierStats(),
      coreTelemetry: getCoreTelemetrySummary(),
      geminiReady: serverGeminiConfigured,
      serverGeminiConfigured,
      geminiSessionState: readGeminiSession(req.headers["x-gemini-session-id"]).state,
      geminiModel,
      modelServerReady,
      modelServerState,
      p2rankReady: p2rankCap.ready,
      p2rankStatus: p2rankCap.status,
      p2rankJavaCompatible: p2rankCap.javaVersionCompatible,
      p2rankJavaVersion: p2rankCap.javaVersion,
      auditLogFailures: AuditLogger.failureCount,
      cacheDiagnostics,
      serviceHealth
    });
  });

  apiRouter.post("/debug/clear-caches", (req, res) => {
    // This wipes shared caches and the live job registry for every user, so presence of a header is
    // not enough: it takes a signed-in admin, or the verified APP_API_TOKEN as a Bearer token. A
    // Gemini session id (anyone can mint one with their own key) or a member account is refused.
    const principal = (req as { principal?: { kind?: string; user?: { role?: string } } }).principal;
    const isAdmin = principal?.kind === "user" && principal.user?.role === "admin";
    const bearer = typeof req.headers?.authorization === "string" && req.headers.authorization.startsWith("Bearer ")
      ? req.headers.authorization.slice("Bearer ".length)
      : "";
    const configuredToken = process.env.APP_API_TOKEN;
    const hasValidToken = Boolean(configuredToken && bearer && safeCompare(bearer, configuredToken));
    if (!isAdmin && !hasValidToken) {
      sendError(res, 403, "FORBIDDEN", "Administrative cache clearance requires an admin sign-in or the server API token.");
      return;
    }

    try {
      // 1. Clear in-memory and persistent SQLite caches across all registered services
      clearAllCaches(true);

      // 2. Delete FoldX disk cache files (.json files in logs/foldx_cache) via the canonical FoldX cache path
      const foldxCacheDir = getFoldxCacheDir();
      let deletedFoldx = 0;
      if (fs.existsSync(foldxCacheDir)) {
        const files = fs.readdirSync(foldxCacheDir);
        for (const file of files) {
          if (file.endsWith(".json")) {
            try {
              fs.unlinkSync(path.join(foldxCacheDir, file));
              deletedFoldx++;
            } catch (_) {}
          }
        }
      }

      res.json({
        status: "success",
        message: "All in-memory and disk caches have been successfully purged.",
        cleared: {
          inMemory: true,
          deletedFoldxFiles: deletedFoldx,
          sqlite: true
        }
      });
    } catch (err: any) {
      console.error("[clear-caches] failed:", err);
      sendError(res, 500, "INTERNAL_ERROR", "Failed to clear caches.");
    }
  });

  apiRouter.get("/version", (req, res) => {
    res.json({
      version: "1.0.0",
      env: process.env.NODE_ENV || "development",
      /**
       * Which revision is actually running.
       *
       * Deployments are gated on CI now, and a broken CI run once deployed anyway; without the
       * revision there is no way to answer "did my fix ship?" from outside the host. Supplied by
       * the deploy pipeline (`BUILD_COMMIT`), with the usual provider aliases as fallbacks.
       */
      commit:
        process.env.BUILD_COMMIT ||
        process.env.GIT_COMMIT ||
        process.env.SOURCE_COMMIT ||
        null,
      builtAt: process.env.BUILD_TIME || null,
    });
  });
}
