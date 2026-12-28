/**
 * state.ts — Route access-tier registry and route-layer re-exports.
 *
 * Prewarm claim stores (`inFlightPrewarms`, `closeStateStores`, `activeBackgroundTasks`) live in
 * `server/services/infra/prewarm-claims.ts` with lazy SQLite/Redis initialization so importing
 * route or middleware modules never opens database files or sockets as a side effect.
 */
import { CONTEXT_SUFFIXES } from "../../src/shared/contextRequest.ts";
import type { EnergeticsData } from "../../src/shared/contracts.ts";
import {
  activeBackgroundTasks,
  closeStateStores,
  inFlightPrewarms,
  PREWARM_CLAIM_TTL_MARGIN_MS,
  PREWARM_CLAIM_TTL_MS,
  type BackgroundTask,
} from "../services/infra/prewarm-claims.ts";

export {
  activeBackgroundTasks,
  closeStateStores,
  inFlightPrewarms,
  PREWARM_CLAIM_TTL_MARGIN_MS,
  PREWARM_CLAIM_TTL_MS,
  type BackgroundTask,
};

export interface FoldXResult {
  pdb: string;
  ddG: number | null;
  status: string;
  foldedResidueIndex: number;
  resolvedChain?: string;
  energetics?: (EnergeticsData & { seed?: number | null }) | null;
}

/**
 * Canonical unprefixed API route prefixes that bypass the legacy `APP_API_TOKEN` gate.
 *
 * Defined ONCE without `/api/v1` duplication (`stripApiV1Prefix` normalizes incoming requests,
 * and `PUBLIC_ENDPOINTS` expands both forms programmatically for backwards compatibility).
 *
 * Note:
 * - `/auth`, `/setup`, `/me`, `/admin`, `/agent/pair` enforce their own `requireUser` / `requireAdmin`
 *   middleware per route, and `accountAccess` still gates every write in `hybrid` and `accounts` modes.
 * - `server/tests/route-access-parity.test.ts` asserts that every `/api/v1/*` route in `doc/code-map/routes.csv`
 *   is accounted for and that zero dead prefixes exist here.
 */
export const PUBLIC_ENDPOINT_PREFIXES = [
  // Accounts & pairing (each route enforces its own `requireUser` / `requireAdmin` guard)
  "/auth",
  "/setup",
  "/me",
  "/admin",
  "/agent/pair",
  // Health, OpenAPI & telemetry
  "/health",
  "/version",
  // Exempt from the token gate in every mode, but live telemetry (`/diagnostics`, `/sidecar-health`,
  // `/capabilities`) and data/reference/job reads (`/evidence-context/*`, `/literature/*`, `/sequence/*`,
  // `/pdb/*`, `/alphafold-pdb/*`, `/homologs/*`, `/foldx-job/*`, `/pocket-job/*`, `/remote-submissions/*`)
  // each carry `requireSignInWhenAccountsOn` (server/auth/middleware.ts), which refuses an anonymous
  // reader in `accounts` mode only. In `accounts` mode a signed-out visitor is shown the sign-in page,
  // so there is no reader to serve; `/health`, `/version`, `/openapi.json` and `/docs` stay open.
  // `/diagnostics` also redacts per principal whatever the mode: `foldxDetail.availableViaAgent` counts
  // only the asking person's own paired computers and is false when anonymous, which `health.test.ts` pins.
  "/diagnostics",
  "/openapi.json",
  "/docs",
  "/sidecar-health",
  "/capabilities",
  // Gemini BYOK session management
  "/session/keys",
  "/session/refresh",
  // Structure & literature reference reads
  "/sequence",
  "/pdb",
  "/alphafold-pdb",
  "/homologs",
  "/literature",
  // Biophysics, pocket & job polling
  "/pocket-finder",
  "/pocket-job",
  "/nearest-residues",
  "/generate-mutant",
  "/remote-submissions",
  "/foldx-job",
  "/thermompnn-submit",
  "/analyze-variant-biophysical",
  "/structural-diff",
  "/structural-align",
  "/validate-japanfold-key",
  "/structure/multimer",
  "/structure/multimer/import",
  "/ppi/binding-affinity",
  // Variant intake, analysis & AlphaGenome
  "/analyze-variant",
  "/analyze-variant-narrative",
  "/resolve-gene",
  "/translate-variant",
  "/numbering-proof",
  "/alphagenome/region-saturation",
  "/alphagenome/verify-connection",
] as const;

/**
 * Routes deliberately excluded from `PUBLIC_ENDPOINT_PREFIXES` (checked by `route-access-parity.test.ts`
 * so newly added endpoints cannot accidentally fall into an unintended tier):
 *   - `token_or_session`: requires `APP_API_TOKEN`, `X-Gemini-Session-ID`, or a signed-in user cookie
 *   - `user_account`: requires a signed-in user (`requireUser`)
 *   - `agent_token`: requires a paired agent bearer token (`accountAccess` / `isAgentPath`)
 */
export const NON_PUBLIC_ENDPOINT_TIERS = {
  token_or_session: [
    // `/debug/clear-caches` is listed here but the list is NOT the only thing in front of it: it also
    // checks inside its handler, where it takes a signed-in admin or the verified `APP_API_TOKEN`,
    // because it wipes shared caches for everyone. Its read-only twin `/debug/cache-stats` was removed
    // on 2026-12-27 (issue #364): nothing called it. `/diagnostics` already sends `getDiagnostics()`
    // (`getMemoryReport().caches`, including per-cache `calculatedSizeBytes` and
    // `estimatedEntryBytes`); only the aggregate totals (`totalEntries`, `totalEstimatedBytes`) and
    // `budgetWarning` / `budgetLimitBytes` from `getMemoryReport()` are omitted there.
    "/debug/clear-caches",
    "/spliceai/score",
    "/ppi/binding-shift",
    "/jobs/:jobId/cancel",
  ],
  user_account: [
    "/my-jobs",
  ],
  agent_token: [
    "/agent/claim",
    "/agent/register",
    "/agent/self",
    "/agent/tools/foldx",
    "/agent/jobs/:jobId/fail",
    "/agent/jobs/:jobId/heartbeat",
    "/agent/jobs/:jobId/result",
  ],
} as const;

export const PUBLIC_ENDPOINTS: readonly string[] = PUBLIC_ENDPOINT_PREFIXES.flatMap((prefix) => [
  prefix,
  `/api/v1${prefix}`,
]);

const PUBLIC_PREFIX_SET: ReadonlySet<string> = new Set(PUBLIC_ENDPOINT_PREFIXES);
const PUBLIC_CONTEXT_READ_NORMALIZED = new RegExp(
  `^/evidence-context/[^/]+(?:/(?:${CONTEXT_SUFFIXES.join("|")}))?$`,
);

/** Strips an optional leading `/api/v1` prefix while keeping a leading `/`. */
export function stripApiV1Prefix(reqPath: string): string {
  if (reqPath === "/api/v1") return "/";
  if (reqPath.startsWith("/api/v1/")) return reqPath.slice("/api/v1".length);
  return reqPath;
}

/** True when `(method, reqPath)` is exempt from the legacy `APP_API_TOKEN` gate. */
export function isPublicEndpointPath(reqPath: string, method = "GET"): boolean {
  const normalized = stripApiV1Prefix(reqPath);
  if (method === "GET" && PUBLIC_CONTEXT_READ_NORMALIZED.test(normalized)) {
    return true;
  }
  if (PUBLIC_PREFIX_SET.has(normalized)) {
    return true;
  }
  for (const prefix of PUBLIC_ENDPOINT_PREFIXES) {
    if (normalized.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  return false;
}
