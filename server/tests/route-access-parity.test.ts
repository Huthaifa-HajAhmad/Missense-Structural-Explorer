import { describe, expect, it } from "vitest";
import { buildCodeMap } from "../../scripts/code-map.ts";
import {
  isPublicEndpointPath,
  NON_PUBLIC_ENDPOINT_TIERS,
  PUBLIC_ENDPOINT_PREFIXES,
  stripApiV1Prefix,
} from "../routes/state.ts";

interface RegisteredRoute {
  method: string;
  v1Path: string;
  unprefixedPath: string;
}

function concreteSamplePath(expressPattern: string): string {
  return expressPattern.replace(/:([A-Za-z0-9_]+)/g, "sample_$1").replace(/\/+$/, "") || "/";
}

function loadApiV1Routes(): RegisteredRoute[] {
  const csv = buildCodeMap().files["routes.csv"] ?? "";
  const lines = csv.trim().split(/\r?\n/).slice(1);
  const routes: RegisteredRoute[] = [];
  for (const line of lines) {
    const [method, routePath] = line.split(",");
    if (!method || !routePath || !routePath.startsWith("/api/v1/")) continue;
    const unprefixed = stripApiV1Prefix(routePath).replace(/\/+$/, "") || "/";
    routes.push({ method, v1Path: routePath, unprefixedPath: unprefixed });
  }
  return routes;
}

describe("Route Access-Tier Parity (routes.csv vs state.ts)", () => {
  const routes = loadApiV1Routes();
  const nonPublicPatterns = [
    ...NON_PUBLIC_ENDPOINT_TIERS.token_or_session,
    ...NON_PUBLIC_ENDPOINT_TIERS.user_account,
    ...NON_PUBLIC_ENDPOINT_TIERS.agent_token,
  ];

  it("classifies every /api/v1/* route in routes.csv into exactly one access tier", () => {
    expect(routes.length).toBeGreaterThan(20);
    const unclassified: string[] = [];
    const overlapping: string[] = [];

    for (const r of routes) {
      const sampleV1 = concreteSamplePath(r.v1Path);
      const isPublic = isPublicEndpointPath(sampleV1, r.method);
      const isExplicitlyNonPublic = nonPublicPatterns.includes(
        r.unprefixedPath as (typeof nonPublicPatterns)[number],
      );

      if (!isPublic && !isExplicitlyNonPublic) {
        unclassified.push(`${r.method} ${r.v1Path}`);
      }
      if (isPublic && isExplicitlyNonPublic) {
        overlapping.push(`${r.method} ${r.v1Path}`);
      }
    }

    expect(
      unclassified,
      "Unclassified /api/v1/* route(s): add to PUBLIC_ENDPOINT_PREFIXES or NON_PUBLIC_ENDPOINT_TIERS in server/routes/state.ts",
    ).toEqual([]);
    expect(
      overlapping,
      "Route(s) matched both PUBLIC_ENDPOINT_PREFIXES and NON_PUBLIC_ENDPOINT_TIERS",
    ).toEqual([]);
  });

  it("keeps zero dead prefixes in PUBLIC_ENDPOINT_PREFIXES and NON_PUBLIC_ENDPOINT_TIERS", () => {
    const deadPublicPrefixes = PUBLIC_ENDPOINT_PREFIXES.filter(
      (prefix) =>
        !routes.some(
          (r) => r.unprefixedPath === prefix || r.unprefixedPath.startsWith(`${prefix}/`),
        ),
    );
    const deadNonPublicEntries = nonPublicPatterns.filter(
      (pattern) => !routes.some((r) => r.unprefixedPath === pattern),
    );

    expect(deadPublicPrefixes, "Dead prefixes in PUBLIC_ENDPOINT_PREFIXES").toEqual([]);
    expect(deadNonPublicEntries, "Dead entries in NON_PUBLIC_ENDPOINT_TIERS").toEqual([]);
  });

  it("treats /api/v1-prefixed and unprefixed paths identically in isPublicEndpointPath", () => {
    for (const prefix of PUBLIC_ENDPOINT_PREFIXES) {
      expect(isPublicEndpointPath(prefix, "POST")).toBe(true);
      expect(isPublicEndpointPath(`/api/v1${prefix}`, "POST")).toBe(true);
      expect(isPublicEndpointPath(`${prefix}/subpath`, "GET")).toBe(true);
      expect(isPublicEndpointPath(`/api/v1${prefix}/subpath`, "GET")).toBe(true);
    }
    expect(isPublicEndpointPath("/api/v1/evidence-context/BRCA1/dosage", "GET")).toBe(true);
    expect(isPublicEndpointPath("/api/v1/evidence-context/BRCA1/dosage", "POST")).toBe(false);
    expect(isPublicEndpointPath("/api/v1/spliceai/score", "POST")).toBe(false);
    expect(isPublicEndpointPath("/api/v1/ppi/binding-shift", "POST")).toBe(false);
    expect(isPublicEndpointPath("/api/v1/debug/clear-caches", "POST")).toBe(false);
  });
});
