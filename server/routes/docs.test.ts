import { describe, it, expect } from "vitest";
import express from "express";
import fs from "node:fs";
import path from "node:path";
import { docsRouter } from "./docs.ts";
import { generateOpenApiSpec } from "../services/infra/openapi.ts";
import { buildCodeMap } from "../../scripts/code-map.ts";


describe("OpenAPI & Documentation Routes", () => {
  it("should generate a valid OpenAPI 3.1.0 specification object", () => {
    const spec = generateOpenApiSpec();
    expect(spec.openapi).toBe("3.1.0");
    expect(spec.info.title).toBe("Missense Structural Explorer API");
    expect(spec.paths["/translate-variant"]).toBeDefined();
    expect(spec.paths["/analyze-variant"]).toBeDefined();
    expect(spec.paths["/generate-mutant"]).toBeDefined();
    expect(spec.paths["/my-jobs"]).toBeDefined();
    expect(spec.components.securitySchemes.SessionAuth).toBeDefined();
    expect(spec.components.securitySchemes.SessionCookie).toBeDefined();
  });

  /**
   * The spec once listed `/biophysical-analysis`, `/find-pocket` and `/align-sequences`, none of which
   * the server has ever registered, while the account, job and admin routes were missing entirely. An
   * agent reading the spec got 404s for the first and could not discover the second. Both directions
   * are now checked against the route source.
   */
  describe("matches the registered routes", () => {
    const routesDir = path.join(__dirname);
    const codeMap = buildCodeMap();

    /**
     * `METHOD /path/{param}` (without `/api/v1` prefix) from the AST-derived code map,
     * optionally filtered to specific relative route files (`server/routes/...`).
     */
    const registered = (onlyFiles?: string[]): Set<string> => {
      const filterSet = onlyFiles ? new Set(onlyFiles) : null;
      const out = new Set<string>();
      const lines = codeMap.files["routes.csv"].trim().split("\n").slice(1);
      for (const line of lines) {
        const [method, fullPath, , , file] = line.split(",");
        if (!fullPath?.startsWith("/api/v1/")) continue;
        if (filterSet && !filterSet.has(file)) continue;
        const relPath = fullPath.slice("/api/v1".length).replace(/:([A-Za-z0-9_]+)/g, "{$1}");
        out.add(`${method.toUpperCase()} ${relPath}`);
      }
      return out;
    };
    const documented = (): Set<string> => {
      const out = new Set<string>();
      for (const [p, ops] of Object.entries(generateOpenApiSpec().paths as Record<string, object>)) {
        for (const method of Object.keys(ops)) out.add(`${method.toUpperCase()} ${p}`);
      }
      return out;
    };

    it("documents no route the server does not register", () => {
      const all = registered();
      const fictional = [...documented()].filter((op) => !all.has(op));
      expect(fictional, "documented in openapi but not registered by any route file").toEqual([]);
    });

    it("documents every account, admin, agent and job route", () => {
      const accountRoutes = registered(["server/routes/auth.ts", "server/routes/admin.ts", "server/routes/agent.ts"]);
      const jobRoutes = [...registered(["server/routes/biophysics/polling.ts"])].filter((op) => / \/(my-jobs|jobs\/)/.test(op));
      const docs = documented();
      const missing = [...accountRoutes, ...jobRoutes].filter((op) => !docs.has(op));
      expect(jobRoutes.length).toBeGreaterThan(0);
      expect(missing, "registered but missing from server/services/infra/openapi-compute.ts").toEqual([]);
    });

    /**
     * Presence of a PATH is not accuracy of its contract. Review 3 found `POST /pocket-finder` really
     * answering `409 STALE_STRUCTURE_REF` while the spec documented only 200/400/422/429/503, and this
     * gate passed it because it never looked at status codes. These two are the statuses a caller has
     * to handle to use the endpoint at all, so they are pinned to the handler's own source: if the
     * route stops sending one, the spec must stop promising it too.
     */
    it("documents the 409 that the pocket and residue routes really send", () => {
      const spec = generateOpenApiSpec().paths as Record<string, any>;
      const pocketSource = fs.readFileSync(path.join(routesDir, "biophysics", "pocket.ts"), "utf8");
      const sendsStaleRef = /sendError\(res,\s*409,\s*"STALE_STRUCTURE_REF"/.test(pocketSource);
      expect(sendsStaleRef, "biophysical/pocket.ts no longer sends 409 STALE_STRUCTURE_REF").toBe(true);

      for (const p of ["/pocket-finder", "/nearest-residues"]) {
        expect(Object.keys(spec[p].post.responses), `${p} documented responses`).toContain("409");
      }
    });

    it("documents the 503 on exactly the agent routes a paused server refuses", () => {
      const spec = generateOpenApiSpec().paths as Record<string, any>;
      const standbyText = (op: any): string => op.responses["503"]?.description ?? "";
      for (const op of [spec["/agent/claim"].post, spec["/agent/self"].delete, spec["/me/agents/{id}"].delete]) {
        expect(standbyText(op), op.operationId).toContain("STANDBY");
      }
      // These keep working during a handover (`allowPaused` in routes/agent.ts).
      const job = "/agent/jobs/{jobId}";
      for (const op of [spec["/agent/register"].post, spec[`${job}/heartbeat`].post, spec[`${job}/result`].post, spec[`${job}/fail`].post]) {
        expect(standbyText(op), op.operationId).toContain("QUEUE_UNAVAILABLE");
        expect(standbyText(op), op.operationId).not.toContain("STANDBY");
      }
    });

    /**
     * The write routes are session-gated in `hybrid`/`accounts` mode (`accountAccess`), so the spec
     * must say so: an agent reading it otherwise codes an unauthenticated cancel and meets a 401.
     */
    it("marks every job write as requiring a session", () => {
      const spec = generateOpenApiSpec().paths as Record<string, any>;
      expect(spec["/jobs/{jobId}/cancel"].post.security).toBeDefined();
      expect(spec["/my-jobs"].get.security).toBeDefined();
    });
  });

  /**
   * The gate used to assert only that PATHS exist, so a field could be added to a schema, promised
   * in the docs and then removed — or documented on the request while the response quietly carried
   * it — with nothing failing. The genome-build trail is the case that motivated this: it travels on
   * the analysis RESULT (which is what a report reads), and an agent reading the spec saw it only as
   * an input.
   */
  it("documents the genome-build trail on the analysis RESPONSE, not only the request", () => {
    const spec = generateOpenApiSpec() as any;
    const analyze200 = spec.paths["/analyze-variant"].post.responses["200"].content["application/json"].schema;
    const props: Record<string, any> = analyze200.properties ?? {};

    for (const field of ["assembly", "resolvedAssembly", "liftedGenomicCoordinates", "coordinateLift"]) {
      expect(props[field], `${field} must be documented on the analyze-variant 200 schema`).toBeDefined();
    }

    // The request documents the FACTS it accepts …
    const analyzeRequest = spec.paths["/analyze-variant"].post.requestBody.content["application/json"].schema;
    const requestProps: Record<string, any> = analyzeRequest.properties ?? {};
    expect(requestProps["assembly"]).toBeDefined();
    expect(requestProps["genomicCoordinates"]).toBeDefined();
    expect(requestProps["liftedGenomicCoordinates"]).toBeDefined();
    expect(requestProps["resolvedAssembly"]).toBeDefined();
    // … and marks the decision record as derived, because the route does not accept it from a caller.
    expect(requestProps["coordinateLift"]?.readOnly).toBe(true);
  });

  it("should serve OpenAPI JSON and HTML documentation via Express router", async () => {
    const app = express();
    app.use(docsRouter);

    const specRes = await new Promise<{ headers: Record<string, string>; body: any }>((resolve) => {
      const req = { method: "GET", url: "/openapi.json", headers: {} } as any;
      const res = {
        headers: {} as Record<string, string>,
        setHeader(key: string, val: string) { this.headers[key] = val; return this; },
        json(data: any) { resolve({ headers: this.headers, body: data }); },
        send(data: any) { resolve({ headers: this.headers, body: data }); }
      } as any;
      docsRouter(req, res, () => {});
    });

    expect(specRes.headers["Content-Type"]).toContain("application/json");
    expect(specRes.body.openapi).toBe("3.1.0");

    const htmlRes = await new Promise<{ headers: Record<string, string>; body: any }>((resolve) => {
      const req = { method: "GET", url: "/docs", headers: {} } as any;
      const res = {
        headers: {} as Record<string, string>,
        setHeader(key: string, val: string) { this.headers[key] = val; return this; },
        json(data: any) { resolve({ headers: this.headers, body: data }); },
        send(data: any) { resolve({ headers: this.headers, body: data }); }
      } as any;
      docsRouter(req, res, () => {});
    });

    expect(htmlRes.headers["Content-Type"]).toContain("text/html");
    expect(htmlRes.body.toLowerCase()).toContain("<!doctype html>");
    expect(htmlRes.body).toContain("Missense Structural Explorer API Documentation");
  });
});
