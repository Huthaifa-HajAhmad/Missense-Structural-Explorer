import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SidecarAdapter } from "../external-api/adapters/service-adapters.ts";
import { clearEnergyModelCaches, submitThermoMpnnJob, THERMOMPNN_SIDECAR_BUDGET } from "./energy-models.ts";
import { runStabilityOracleAnalysisDetailed } from "./stabilityoracle.ts";
import { SIDECAR_BUDGET_HEADER } from "../infra/sidecar-budget.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const golden = JSON.parse(
  fs.readFileSync(path.join(here, "__tests__/fixtures/sidecar-contracts.json"), "utf8")
);

describe("Node <-> Python ML Sidecar wire contract & standby resilience", () => {
  const originalSecret = process.env.SIDECAR_SECRET;

  beforeEach(() => {
    process.env.SIDECAR_SECRET = "contract-test-shared-secret";
    clearEnergyModelCaches();
  });

  afterEach(() => {
    if (originalSecret === undefined) {
      delete process.env.SIDECAR_SECRET;
    } else {
      process.env.SIDECAR_SECRET = originalSecret;
    }
    vi.restoreAllMocks();
  });

  it("maps Python /health warming_up vs ready payloads accurately in SidecarAdapter without false-green banners", async () => {
    const adapter = new SidecarAdapter();

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify(golden.healthWarmingUp), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(golden.healthReady), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      );

    const warming = await adapter.healthCheck();
    expect(warming.healthy).toBe(false);
    expect(warming.state).toBe("warming_up");

    const ready = await adapter.healthCheck();
    expect(ready.healthy).toBe(true);
    expect(ready.state).toBe("ready");
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("emits the golden ThermoMPNN request headers/body and maps 200, 503 busy, and 503 warmup into clean non-fatal states", async () => {
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: unknown = null;

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const h = new Headers(init?.headers);
      capturedHeaders = {
        contentType: h.get("content-type") ?? "",
        secret: h.get("x-sidecar-secret") ?? "",
        budget: h.get(SIDECAR_BUDGET_HEADER) ?? "",
      };
      capturedBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify(golden.thermompnn.successResponse), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const okResult = await submitThermoMpnnJob(
      golden.thermompnn.request.pdb_content,
      golden.thermompnn.request.mutation
    );
    expect(capturedBody).toEqual(golden.thermompnn.request);
    expect(capturedHeaders).toEqual({
      contentType: "application/json",
      secret: "contract-test-shared-secret",
      budget: String(THERMOMPNN_SIDECAR_BUDGET.budgetMs),
    });
    expect(okResult).toEqual({
      jobId: null,
      prediction: golden.thermompnn.successResponse.ddG,
      status: "done",
    });

    // Clear cache to test 503 busy and 503 warmup responses (governedFetch retries 503s only when configured;
    // mockImplementation returns 503 consistently).
    clearEnergyModelCaches();
    fetchSpy.mockImplementation(async () =>
      new Response(JSON.stringify(golden.thermompnn.busy503Response), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      })
    );
    const busyResult = await submitThermoMpnnJob(
      golden.thermompnn.request.pdb_content,
      "RA408Q"
    );
    expect(busyResult.status).toBe("busy");
    expect(busyResult.prediction).toBeNull();

    clearEnergyModelCaches();
    fetchSpy.mockImplementation(async () =>
      new Response(JSON.stringify(golden.thermompnn.warmup503Response), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      })
    );
    const warmupResult = await submitThermoMpnnJob(
      golden.thermompnn.request.pdb_content,
      "RA408G"
    );
    expect(warmupResult.status).toBe("unavailable");
    expect(warmupResult.prediction).toBeNull();
  });

  it("emits the golden StabilityOracle request headers/body and parses the Pydantic response shape", async () => {
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: unknown = null;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const h = new Headers(init?.headers);
      capturedHeaders = {
        contentType: h.get("content-type") ?? "",
        secret: h.get("x-sidecar-secret") ?? "",
        budget: h.get(SIDECAR_BUDGET_HEADER) ?? "",
      };
      capturedBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify(golden.stabilityoracle.successResponse), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const outcome = await runStabilityOracleAnalysisDetailed(
      "PAH",
      "p.Arg408Trp",
      "P00439",
      golden.stabilityoracle.request.sequence,
      golden.stabilityoracle.request.wtPdb,
      "A",
      45_000
    );

    expect(capturedBody).toEqual(golden.stabilityoracle.request);
    expect(capturedHeaders).toEqual({
      contentType: "application/json",
      secret: "contract-test-shared-secret",
      budget: "45000",
    });
    expect(outcome).toEqual({
      kind: "value",
      result: {
        ddG: golden.stabilityoracle.successResponse.ddG,
        isStabilizing: false,
        contactsAnalyzed: golden.stabilityoracle.successResponse.contactsAnalyzed,
        provenance: golden.stabilityoracle.successResponse.provenance,
      },
    });
  });
});
