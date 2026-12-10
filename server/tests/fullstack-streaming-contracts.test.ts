import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import zlib from "node:zlib";
import {
  narrativeAnalysisResponseSchema,
  translateVariantResponseSchema,
} from "../../src/shared/contracts.ts";
import { closeAccountsDb, createUser } from "../auth/store.ts";
import { hashPassword } from "../auth/password.ts";
import {
  restoreEnvVar,
  startFullStackTestServer,
  type FullStackTestServer,
} from "./helpers/create-test-server.ts";

describe("Full-stack streaming flush under compression(), admin lockout invariants, and wire contracts", () => {
  let harness: FullStackTestServer;
  let releaseSecondFrame: (() => void) | null = null;

  beforeAll(async () => {
    harness = await startFullStackTestServer({
      customizeApp(app) {
        // Simulates progressive JSON line streaming behind `compression()` (compressible mime type, no `no-transform`).
        app.get("/__test/ndjson-progressive", async (_req, res) => {
          res.status(200);
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          res.write(`${JSON.stringify({ type: "frame", seq: 1, pad: "x".repeat(2048) })}\n`);
          (res as any).flush?.();
          await new Promise<void>((resolve) => {
            releaseSecondFrame = resolve;
          });
          res.write(`${JSON.stringify({ type: "frame", seq: 2 })}\n`);
          res.end();
        });
      },
    });
  });

  afterAll(async () => {
    await harness.close();
  });

  beforeEach(() => {
    closeAccountsDb();
    releaseSecondFrame = null;
    process.env.APP_API_TOKEN = harness.apiToken;
  });

  it("gzip-compresses and flushes frame 1 over the socket before frame 2 is written when client sends Accept-Encoding: gzip", async () => {
    const framesSeenBeforeRelease: number[] = [];
    let observedEncoding: string | undefined;
    const allLines = await new Promise<string[]>((resolve, reject) => {
      const url = new URL(`${harness.baseUrl}/__test/ndjson-progressive`);
      const req = http.request(
        {
          hostname: url.hostname,
          port: url.port,
          path: url.pathname,
          method: "GET",
          headers: { "Accept-Encoding": "gzip" },
        },
        (res) => {
          observedEncoding = res.headers["content-encoding"];
          const stream = res.pipe(zlib.createGunzip({ flush: zlib.constants.Z_SYNC_FLUSH }));

          let text = "";
          stream.on("data", (chunk: Buffer | string) => {
            text += chunk.toString();
            const parsedLines = text
              .split("\n")
              .filter(Boolean)
              .map((line) => JSON.parse(line));
            if (parsedLines.some((f) => f.seq === 1) && releaseSecondFrame) {
              framesSeenBeforeRelease.push(...parsedLines.map((f) => f.seq));
              const release = releaseSecondFrame;
              releaseSecondFrame = null;
              release();
            }
          });
          stream.on("end", () => {
            resolve(text.split("\n").filter(Boolean));
          });
          stream.on("error", reject);
        }
      );
      req.on("error", reject);
      req.end();
    });

    expect(observedEncoding).toBe("gzip");
    expect(framesSeenBeforeRelease).toEqual([1]);
    expect(allLines.map((l) => JSON.parse(l).seq)).toEqual([1, 2]);
  });

  it("exercises /api/v1/admin/* invite lifecycle, LAST_ADMIN lockout guard, and member session revocation", async () => {
    const prevMode = process.env.AUTH_MODE;
    process.env.AUTH_MODE = "accounts";
    try {
      const password = "correct horse battery staple";
      const admin = createUser({
        email: "admin@lab.example",
        displayName: "Lead Admin",
        passwordHash: await hashPassword(password),
        role: "admin",
        now: Date.now(),
      });
      const member = createUser({
        email: "colleague@lab.example",
        displayName: "Colleague",
        passwordHash: await hashPassword(password),
        role: "member",
        now: Date.now(),
      });

      const login = async (email: string) => {
        const res = await fetch(`${harness.baseUrl}/api/v1/auth/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email, password }),
        });
        expect(res.status).toBe(200);
        return res.headers
          .getSetCookie()
          .find((c) => c.startsWith("mse_session="))!
          .split(";")[0];
      };

      const adminCookie = await login("admin@lab.example");
      const memberCookie = await login("colleague@lab.example");

      // Non-admin must be refused 403 on /admin/*.
      const forbiddenRes = await fetch(`${harness.baseUrl}/api/v1/admin/users`, {
        headers: { Cookie: memberCookie },
      });
      expect(forbiddenRes.status).toBe(403);

      // Invite creation, listing, and withdrawal.
      const createInv = await fetch(`${harness.baseUrl}/api/v1/admin/invites`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: adminCookie },
        body: JSON.stringify({ email: "invitee@lab.example", role: "member" }),
      });
      expect(createInv.status).toBe(201);
      const invJson = await createInv.json();
      expect(invJson.inviteUrl).toContain("#invite=");

      const listInv = await fetch(`${harness.baseUrl}/api/v1/admin/invites`, {
        headers: { Cookie: adminCookie },
      });
      const { invites } = await listInv.json();
      expect(invites).toHaveLength(1);

      const delInv = await fetch(`${harness.baseUrl}/api/v1/admin/invites/${invites[0].id}`, {
        method: "DELETE",
        headers: { Cookie: adminCookie },
      });
      expect(delInv.status).toBe(204);

      // Sole-admin lockout guard: demoting or disabling the last active admin must return 409 LAST_ADMIN.
      for (const patch of [{ role: "member" }, { status: "disabled" }]) {
        const lockoutRes = await fetch(`${harness.baseUrl}/api/v1/admin/users/${admin.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json", Cookie: adminCookie },
          body: JSON.stringify(patch),
        });
        expect(lockoutRes.status).toBe(409);
        expect((await lockoutRes.json()).error.code).toBe("LAST_ADMIN");
      }

      // Disabling a member immediately revokes their active session cookie.
      const disableRes = await fetch(`${harness.baseUrl}/api/v1/admin/users/${member.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Cookie: adminCookie },
        body: JSON.stringify({ status: "disabled" }),
      });
      expect(disableRes.status).toBe(200);

      const meAfterDisable = await fetch(`${harness.baseUrl}/api/v1/auth/me`, {
        headers: { Cookie: memberCookie },
      });
      expect(meAfterDisable.status).toBe(401);
    } finally {
      restoreEnvVar("AUTH_MODE", prevMode);
    }
  });

  it("validates outgoing HTTP responses against shared Zod wire contracts and OpenAPI 3.1 structure", async () => {
    const fetchOriginal = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(harness.baseUrl)) {
        return fetchOriginal(input as any, init);
      }
      if (url.includes("rest.ensembl.org")) {
        return new Response(
          JSON.stringify([
            {
              seq_region_name: "12",
              start: 102851561,
              allele_string: "C/T",
              transcript_consequences: [
                {
                  transcript_id: "ENST00000553106",
                  canonical: 1,
                  hgvsp: "ENSP00000448059:p.Arg408Trp",
                  gene_symbol: "PAH",
                },
              ],
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.includes("generativelanguage.googleapis.com")) {
        return new Response(
          JSON.stringify({
            error: {
              code: 400,
              message: "API key not valid. Please pass a valid API key.",
              status: "INVALID_ARGUMENT",
              details: [{ reason: "API_KEY_INVALID" }],
            },
          }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });

    try {
      const transRes = await fetch(`${harness.baseUrl}/api/v1/translate-variant`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${harness.apiToken}`,
        },
        body: JSON.stringify({ variant: "12-102851561-C-T" }),
      });
      expect(transRes.status).toBe(200);
      const parsedTranslate = translateVariantResponseSchema.parse(await transRes.json());
      expect(parsedTranslate.gene).toBe("PAH");
      expect(parsedTranslate.variant).toBe("p.Arg408Trp");

      // Rule-based fallback narrative response must satisfy the shared narrativeAnalysisResponseSchema.
      const prevKey = process.env.GEMINI_API_KEY;
      process.env.GEMINI_API_KEY = "";
      try {
        const narRes = await fetch(`${harness.baseUrl}/api/v1/analyze-variant-narrative`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${harness.apiToken}`,
          },
          body: JSON.stringify({
            gene: "PAH",
            variant: "p.Arg408Trp",
            uniprotId: "P00439",
            sequence: "M".repeat(452),
          }),
        });
        expect(narRes.status).toBe(200);
        const parsedNarrative = narrativeAnalysisResponseSchema.parse(await narRes.json());
        expect(parsedNarrative.isFallback).toBe(true);
        expect(parsedNarrative.insights?.source).toBe("rule_based");
      } finally {
        restoreEnvVar("GEMINI_API_KEY", prevKey);
      }

      // OpenAPI spec structural contract check.
      const openApiRes = await fetch(`${harness.baseUrl}/api/v1/openapi.json`);
      expect(openApiRes.status).toBe(200);
      const spec = await openApiRes.json();
      expect(spec.openapi).toMatch(/^3\.1\./);
      expect(spec.paths["/translate-variant"] || spec.paths["/api/v1/translate-variant"]).toBeDefined();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
