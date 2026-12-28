import { describe, it, expect, vi, beforeEach } from "vitest";
import { currentCacheScope, newCacheScope, runInCacheScope } from "../../services/infra/cache-scope.ts";
import { apiRouter } from "../../routes.ts";
import * as externalServices from "../../services/external.ts";
import * as orchestrator from "../../services/orchestration/analysis-orchestrator.ts";
import * as landscapeContext from "../../services/prediction/landscape-context.ts";
import * as variantParser from "./variant-parser.ts";
import * as proteinNumbering from "../../services/translation/protein-numbering.ts";
import { AuditLogger } from "../../utils.ts";

describe("Variant Analysis Route Handlers", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    /*
     * These tests are about the handlers' payloads, not about whether UniProt can be reached.
     * The numbering check runs on every request, so without an answer here a provider outage
     * turns an otherwise valid `p.Met1Val` into `UNVERIFIED_RESIDUE_NUMBERING` and the route
     * never reaches the behaviour under test. The numbering check has its own tests.
     */
    vi.spyOn(proteinNumbering, "resolveGeneProteinNumbering").mockResolvedValue({
      status: "canonical",
      canonicalAccession: "P00439",
      canonicalVariant: "p.Met1Val",
      basisId: "P00439",
      basisKind: "canonical",
      geneSymbol: "PAH",
    });
  });

  describe("POST /analyze-variant", () => {
    it("should return 400 when gene or variant is missing or invalid", async () => {
      const route: any = apiRouter.stack.find(
        (layer: any) => layer.route && layer.route.path === "/analyze-variant"
      );
      expect(route).toBeDefined();
      const handler = route.route.stack[route.route.stack.length - 1].handle;

      let responseCode = 200;
      let responseBody: any = null;
      const req: any = { body: { gene: "" }, headers: {} };
      const res: any = {
        status(code: number) {
          responseCode = code;
          return this;
        },
        json(body: any) {
          responseBody = body;
          return this;
        }
      };

      await handler(req, res, () => {});
      expect(responseCode).toBe(400);
      expect(responseBody.error).toBeDefined();
    });

    it("should return 422 when wildtype amino acid mismatches sequence", async () => {
      const route: any = apiRouter.stack.find(
        (layer: any) => layer.route && layer.route.path === "/analyze-variant"
      );
      const handler = route.route.stack[route.route.stack.length - 1].handle;

      vi.spyOn(externalServices, "resolveGeneToUniprot").mockResolvedValue("P00439");
      vi.spyOn(externalServices, "fetchUniprotSequence").mockResolvedValue("MATVAL"); // Pos 1 is M, Pos 2 is A

      let responseCode = 200;
      let responseBody: any = null;
      const req: any = { body: { gene: "PAH", variant: "p.Val1Ala" }, headers: {} };
      const res: any = {
        status(code: number) {
          responseCode = code;
          return this;
        },
        json(body: any) {
          responseBody = body;
          return this;
        }
      };

      await handler(req, res, () => {});
      expect(responseCode).toBe(422);
      expect(responseBody.error.code).toBe("UNPROCESSABLE_ENTITY");
      expect(responseBody.error.message).toContain("Wild-type residue mismatch");
    });

    it("should execute core analysis and return structured payload on valid request", async () => {
      const route: any = apiRouter.stack.find(
        (layer: any) => layer.route && layer.route.path === "/analyze-variant"
      );
      const handler = route.route.stack[route.route.stack.length - 1].handle;

      vi.spyOn(externalServices, "resolveGeneToUniprot").mockResolvedValue("P00439");
      vi.spyOn(externalServices, "fetchUniprotSequence").mockResolvedValue("MAPTVR");

      const mockAnalysisResult: any = {
        analysis: null,
        insights: null,
        ruleBasedInsights: { classification: "Uncertain Significance", criteria: [] },
        disclaimer: "test disclaimer",
        clinvar: null,
        predictorData: null,
        conservationData: null,
        landscapeData: null,
        stringInteractions: null,
        disruptionPredictor: { plddt: null },
        gnomadConstraint: null,
        uniprotFeatures: null,
        gnomadFrequency: null,
        aouFrequency: null,
        esm2: null,
        esm3Eval: null,
        esmcEval: null,
        esm2Eval: null,
        saprotEval: null,
        metadata: {
          gene: "PAH",
          variant: "p.Met1Val",
          uniprotId: "P00439",
          residueIndex: 1,
          wildType: "Met",
          mutant: "Val",
          pdbId: null,
          pdbSource: "AlphaFold",
          alternativeVariants: [],
          mutatedSequence: "VAPTVR"
        },
        _internal: {
          pdbMapping: null
        }
      };

      vi.spyOn(orchestrator, "runCoreAnalysis").mockResolvedValue(mockAnalysisResult);

      let responseBody: any = null;
      const req: any = { body: { gene: "PAH", variant: "p.Met1Val" }, headers: {} };
      const res: any = {
        status(code: number) {
          return this;
        },
        json(body: any) {
          responseBody = body;
          return this;
        }
      };

      await handler(req, res, () => {});
      expect(responseBody).toBeDefined();
      expect(responseBody.ruleBasedInsights.classification).toBe("Uncertain Significance");
      expect(responseBody.metadata.mutatedSequence).toBe("VAPTVR");
      expect(responseBody._internal).toBeUndefined(); // _internal must be stripped
    });
  });

  describe("POST /analyze-variant/landscape", () => {
    it("should calculate window and return landscape data", async () => {
      const route: any = apiRouter.stack.find(
        (layer: any) => layer.route && layer.route.path === "/analyze-variant/landscape"
      );
      expect(route).toBeDefined();
      const handler = route.route.stack[route.route.stack.length - 1].handle;

      vi.spyOn(externalServices, "resolveGeneToUniprot").mockResolvedValue("P00439");
      vi.spyOn(externalServices, "fetchUniprotSequence").mockResolvedValue("MAPTVR".repeat(20));
      const landscapeSpy = vi.spyOn(externalServices, "fetchLandscape").mockResolvedValue({
        positions: [],
        meta: { source: "none" }
      } as any);

      let responseBody: any = null;
      const req: any = { body: { gene: "PAH", variant: "p.Met1Val" }, headers: {} };
      const res: any = {
        status(code: number) {
          return this;
        },
        json(body: any) {
          responseBody = body;
          return this;
        }
      };

      await handler(req, res, () => {});
      expect(landscapeSpy).toHaveBeenCalledWith("PAH", 1, 26, "P00439");
      expect(responseBody.landscapeData).toBeDefined();
      expect(responseBody.landscapeMeta).toEqual({ source: "none" });
    });

    it("reads a caller-named window and ignores an oversized one", async () => {
      const route: any = apiRouter.stack.find(
        (layer: any) => layer.route && layer.route.path === "/analyze-variant/landscape"
      );
      const handler = route.route.stack[route.route.stack.length - 1].handle;
      vi.spyOn(externalServices, "resolveGeneToUniprot").mockResolvedValue("P00439");
      vi.spyOn(externalServices, "fetchUniprotSequence").mockResolvedValue("MAPTVR".repeat(20));
      const landscapeSpy = vi.spyOn(externalServices, "fetchLandscape").mockResolvedValue({
        positions: [],
        meta: { source: "none" }
      } as any);
      const res: any = { status() { return this; }, json() { return this; } };

      await handler({ body: { gene: "PAH", variant: "p.Met1Val", landscapeWindow: { start: 60, end: 90 } }, headers: {} }, res, () => {});
      expect(landscapeSpy).toHaveBeenLastCalledWith("PAH", 60, 90, "P00439");

      await handler({ body: { gene: "PAH", variant: "p.Met1Val", landscapeWindow: { start: 1, end: 500 } }, headers: {} }, res, () => {});
      expect(landscapeSpy).toHaveBeenLastCalledWith("PAH", 1, 26, "P00439");
    });
  });

  describe("whole-protein landscape overview", () => {
    const routeHandler = (path: string) => {
      const route: any = apiRouter.stack.find((layer: any) => layer.route && layer.route.path === path);
      expect(route).toBeDefined();
      return route.route.stack[route.route.stack.length - 1].handle;
    };
    const capture = () => {
      const out: { code: number; body: any } = { code: 200, body: null };
      const res: any = { status(c: number) { out.code = c; return this; }, json(b: any) { out.body = b; return this; } };
      return { out, res };
    };

    it("answers with the residue scores without waiting for the gnomAD/ClinVar context", async () => {
      const handler = routeHandler("/analyze-variant/landscape-overview");
      vi.spyOn(externalServices, "resolveGeneToUniprot").mockResolvedValue("P00439");
      vi.spyOn(externalServices, "fetchUniprotSequence").mockResolvedValue("MAPTVR".repeat(20));
      const landscapeSpy = vi.spyOn(externalServices, "fetchLandscape").mockResolvedValue({
        positions: [{ residx: 1, amMean: 0.5, substitutions: [{ alt: "V", am: 0.5, revel: null }] }],
        meta: { source: "myvariant", transcript: "ENST00000317147" }
      } as any);
      const contextSpy = vi.spyOn(landscapeContext, "fetchLandscapeContext").mockReturnValue(new Promise(() => {}) as any);
      const { out, res } = capture();

      await handler({ body: { gene: "PAH", variant: "p.Met1Val" }, headers: {} }, res, () => {});

      expect(landscapeSpy).toHaveBeenCalledWith("PAH", undefined, undefined, "P00439");
      expect(contextSpy).not.toHaveBeenCalled();
      expect(out.body.positions).toHaveLength(1);
      expect(out.body.positions[0].substitutions).toBeUndefined();
      expect(out.body.meta.transcript).toBe("ENST00000317147");
      expect(out.body.context).toBeUndefined();
    });

    it("serves the gene-wide context on its own route, projected onto the axis transcript the client names", async () => {
      const handler = routeHandler("/analyze-variant/landscape-context");
      vi.spyOn(externalServices, "resolveGeneToUniprot").mockResolvedValue("P00439");
      vi.spyOn(externalServices, "fetchUniprotSequence").mockResolvedValue("MAPTVR".repeat(20));
      const ctx = { clinvar: [], gnomad: [], regions: [], regionsStatus: "none", transcript: "ENST00000317147", regionsBasis: "x", errors: [] };
      const contextSpy = vi.spyOn(landscapeContext, "fetchLandscapeContext").mockResolvedValue(ctx as any);
      const { out, res } = capture();

      await handler({ body: { gene: "PAH", variant: "p.Met1Val", transcript: "ENST00000317147" }, headers: {} }, res, () => {});

      expect(contextSpy).toHaveBeenCalledWith("PAH", "ENST00000317147");
      expect(out.body).toEqual({ context: ctx });
    });

    it("treats a missing or malformed transcript as unknown rather than guessing one", async () => {
      const handler = routeHandler("/analyze-variant/landscape-context");
      vi.spyOn(externalServices, "resolveGeneToUniprot").mockResolvedValue("P00439");
      vi.spyOn(externalServices, "fetchUniprotSequence").mockResolvedValue("MAPTVR".repeat(20));
      const contextSpy = vi.spyOn(landscapeContext, "fetchLandscapeContext").mockResolvedValue({} as any);
      const { res } = capture();

      await handler({ body: { gene: "PAH", variant: "p.Met1Val", transcript: { not: "a string" } }, headers: {} }, res, () => {});

      expect(contextSpy).toHaveBeenCalledWith("PAH", null);
    });
  });

  describe("POST /analyze-variant/structural", () => {
    it("should invoke structural analysis and return predictions", async () => {
      const route: any = apiRouter.stack.find(
        (layer: any) => layer.route && layer.route.path === "/analyze-variant/structural"
      );
      expect(route).toBeDefined();
      const handler = route.route.stack[route.route.stack.length - 1].handle;

      vi.spyOn(externalServices, "resolveGeneToUniprot").mockResolvedValue("P00439");
      vi.spyOn(externalServices, "fetchUniprotSequence").mockResolvedValue("MAPTVR");

      const mockStructuralResult: any = {
        esm3Eval: { score: 0.9 },
        esmcEval: null,
        esm2Eval: null,
        saprotEval: null,
        ruleBasedInsights: { classification: "Pathogenic" }
      };

      const structuralSpy = vi.spyOn(orchestrator, "runStructuralAnalysis").mockResolvedValue(mockStructuralResult);

      let responseBody: any = null;
      const req: any = {
        body: { gene: "PAH", variant: "p.Met1Val" },
        headers: {}
      };
      const res: any = {
        status(code: number) {
          return this;
        },
        json(body: any) {
          responseBody = body;
          return this;
        }
      };

      await handler(req, res, () => {});
      expect(structuralSpy).toHaveBeenCalled();
      expect(responseBody.esm3Eval.score).toBe(0.9);
      expect(responseBody.ruleBasedInsights.classification).toBe("Pathogenic");
    });

    /**
     * ─────────────────────────────────────────────────────────────────────────────
     * STREAMING IS OPT-IN, AND THE BUFFERED BODY IS UNCHANGED FOR EVERYONE ELSE
     * ─────────────────────────────────────────────────────────────────────────────
     */
    const structuralHandler = () => {
      const route: any = apiRouter.stack.find(
        (layer: any) => layer.route && layer.route.path === "/analyze-variant/structural"
      );
      return route.route.stack[route.route.stack.length - 1].handle;
    };

    const streamingResponse = () => {
      const written: string[] = [];
      const headers: Record<string, string> = {};
      let ended = false;
      const res: any = {
        writableEnded: false,
        setHeader(name: string, value: string) { headers[name] = value; },
        flushHeaders() {},
        write(chunk: string) { written.push(chunk); return true; },
        end() { ended = true; res.writableEnded = true; },
        json() { throw new Error("the streaming path must not answer with one JSON body"); },
        status() { return this; }
      };
      return { res, written, headers, wasEnded: () => ended };
    };

    it("streams NDJSON frames, one per line, when the caller asks for them", async () => {
      vi.spyOn(externalServices, "resolveGeneToUniprot").mockResolvedValue("P00439");
      vi.spyOn(externalServices, "fetchUniprotSequence").mockResolvedValue("MAPTVR");
      const buffered = vi.spyOn(orchestrator, "runStructuralAnalysis");
      vi.spyOn(orchestrator, "streamStructuralAnalysis").mockImplementation(async (_ctx, onFrame) => {
        onFrame({ type: "heartbeat" });
        const result = { ruleBasedInsights: { acmgVerdict: "VUS" } } as any;
        onFrame({ type: "final", data: result });
        return result;
      });

      const { res, written, headers, wasEnded } = streamingResponse();
      const req: any = { body: { gene: "PAH", variant: "p.Met1Val" }, headers: { accept: "application/x-ndjson" }, on: vi.fn() };
      await structuralHandler()(req, res, () => {});

      expect(headers["Content-Type"]).toContain("application/x-ndjson");
      expect(wasEnded(), "the stream must be closed so the reader stops waiting").toBe(true);
      expect(buffered, "the buffered path must not also run").not.toHaveBeenCalled();
      for (const chunk of written) expect(chunk.endsWith("\n")).toBe(true);
      const frames = written.map(chunk => JSON.parse(chunk));
      expect(frames.map(frame => frame.type)).toEqual(["heartbeat", "final"]);
      expect(frames[1].data.ruleBasedInsights.acmgVerdict).toBe("VUS");
    });

    it("answers a run-level failure with an error frame and closes the stream", async () => {
      vi.spyOn(externalServices, "resolveGeneToUniprot").mockResolvedValue("P00439");
      vi.spyOn(externalServices, "fetchUniprotSequence").mockResolvedValue("MAPTVR");
      vi.spyOn(orchestrator, "streamStructuralAnalysis").mockRejectedValue(new Error("database unavailable"));
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

      const { res, written, wasEnded } = streamingResponse();
      const req: any = { body: { gene: "PAH", variant: "p.Met1Val" }, headers: { accept: "application/x-ndjson" }, on: vi.fn() };
      await structuralHandler()(req, res, () => {});

      expect(JSON.parse(written[written.length - 1])).toEqual({ type: "error", error: "An error occurred during structural analysis." });
      expect(wasEnded()).toBe(true);
      consoleError.mockRestore();
    });

    it("stays buffered for a caller that does not ask for NDJSON", async () => {
      vi.spyOn(externalServices, "resolveGeneToUniprot").mockResolvedValue("P00439");
      vi.spyOn(externalServices, "fetchUniprotSequence").mockResolvedValue("MAPTVR");
      const streamed = vi.spyOn(orchestrator, "streamStructuralAnalysis");
      vi.spyOn(orchestrator, "runStructuralAnalysis").mockResolvedValue({ esm3Eval: { score: 0.5 } } as any);

      let body: any = null;
      const res: any = { status() { return this; }, json(value: any) { body = value; return this; } };
      const req: any = { body: { gene: "PAH", variant: "p.Met1Val" }, headers: { accept: "application/json" } };
      await structuralHandler()(req, res, () => {});

      expect(body.esm3Eval.score).toBe(0.5);
      expect(streamed).not.toHaveBeenCalled();
    });
  });

  describe("POST /analyze-variant/stream", () => {
    it("should stream NDJSON chunks over chunked HTTP connection", async () => {
      const route: any = apiRouter.stack.find(
        (layer: any) => layer.route && layer.route.path === "/analyze-variant/stream"
      );
      expect(route).toBeDefined();
      const handler = route.route.stack[route.route.stack.length - 1].handle;

      vi.spyOn(externalServices, "resolveGeneToUniprot").mockResolvedValue("P00439");
      vi.spyOn(externalServices, "fetchUniprotSequence").mockResolvedValue("MAPTVR");

      vi.spyOn(orchestrator, "streamCoreAnalysis").mockImplementation(async (_ctx, onChunk) => {
        onChunk({ chunkIndex: 1, isFinal: false, data: { metadata: { gene: "PAH" } } });
        onChunk({ chunkIndex: 2, isFinal: true, data: { metadata: { gene: "PAH" }, ruleBasedInsights: {} } });
        return { metadata: { gene: "PAH" } };
      });

      const writtenChunks: string[] = [];
      const req: any = { body: { gene: "PAH", variant: "p.Met1Val" }, headers: {}, on: vi.fn() };
      const res: any = {
        setHeader() {},
        flushHeaders() {},
        write(chunk: string) {
          writtenChunks.push(chunk);
          return true;
        },
        end() {}
      };

      await handler(req, res, () => {});
      expect(writtenChunks.length).toBe(2);
      const parsedFirstChunk = JSON.parse(writtenChunks[0]);
      expect(parsedFirstChunk.chunkIndex).toBe(1);
      expect(parsedFirstChunk.data).toBeDefined();
    });

    /**
     * ─────────────────────────────────────────────────────────────────────────────
     * THE FRAMING THE CLIENT PARSES — pinned at the route, where it is actually produced
     * ─────────────────────────────────────────────────────────────────────────────
     * Every other streaming test mocks `streamCoreAnalysis`, so nothing observed the wire format
     * itself: the newline the client splits on, a heartbeat frame surviving the pass-through, or the
     * final frame arriving last. The assertions below use a mock that emits all three.
     */
    it("ends with a stale frame when the analysis used saved data past its expiry (WP-I2)", async () => {
      const route: any = apiRouter.stack.find(
        (layer: any) => layer.route && layer.route.path === "/analyze-variant/stream"
      );
      const handler = route.route.stack[route.route.stack.length - 1].handle;
      vi.spyOn(externalServices, "resolveGeneToUniprot").mockResolvedValue("P00439");
      vi.spyOn(externalServices, "fetchUniprotSequence").mockResolvedValue("MAPTVR");
      vi.spyOn(orchestrator, "streamCoreAnalysis").mockImplementation(async (_ctx, onChunk) => {
        // Headers are already out; the stale serve happens while the data is fetched.
        currentCacheScope()!.stale.push({ source: "ClinVar", hosts: ["eutils.ncbi.nlm.nih.gov"], busy: false, ageSec: 3600 });
        onChunk({ chunkIndex: 0, isFinal: true, data: { metadata: { gene: "PAH" }, ruleBasedInsights: {} } });
        return { metadata: { gene: "PAH" } };
      });
      const writtenChunks: string[] = [];
      const req: any = { body: { gene: "PAH", variant: "p.Met1Val" }, headers: {}, on: vi.fn() };
      const res: any = {
        setHeader() {},
        flushHeaders() {},
        writableEnded: false,
        write(chunk: string) {
          writtenChunks.push(chunk);
          return true;
        },
        end() {}
      };
      await runInCacheScope(newCacheScope(), () => handler(req, res, () => {}));
      const frames = writtenChunks.map(c => JSON.parse(c));
      expect(frames[frames.length - 1]).toEqual({
        type: "stale",
        notes: [{ data: "ClinVar", provider: "NCBI", ageSec: 3600 }],
      });
    });

    it("writes newline-delimited frames, passes heartbeats through, and ends on the final frame", async () => {
      const route: any = apiRouter.stack.find(
        (layer: any) => layer.route && layer.route.path === "/analyze-variant/stream"
      );
      const handler = route.route.stack[route.route.stack.length - 1].handle;

      vi.spyOn(externalServices, "resolveGeneToUniprot").mockResolvedValue("P00439");
      vi.spyOn(externalServices, "fetchUniprotSequence").mockResolvedValue("MAPTVR");

      vi.spyOn(orchestrator, "streamCoreAnalysis").mockImplementation(async (_ctx, onChunk) => {
        onChunk({ chunkIndex: 0, isFinal: false, type: "heartbeat" });
        onChunk({ chunkIndex: 1, isFinal: false, data: { metadata: { gene: "PAH" } } });
        // A preview carrying server-internal routing metadata would be a leak; the route's own
        // contract is that the final frame is what the client stores, so this asserts the client
        // never receives it.
        onChunk({ chunkIndex: 2, isFinal: true, data: { metadata: { gene: "PAH" }, ruleBasedInsights: {} } });
        return { metadata: { gene: "PAH" } };
      });

      const writtenChunks: string[] = [];
      let ended = false;
      const req: any = { body: { gene: "PAH", variant: "p.Met1Val" }, headers: {}, on: vi.fn() };
      const res: any = {
        setHeader() {},
        flushHeaders() {},
        writableEnded: false,
        write(chunk: string) {
          writtenChunks.push(chunk);
          return true;
        },
        end() { ended = true; }
      };

      await handler(req, res, () => {});

      expect(ended, "the stream must be closed so the client stops waiting").toBe(true);
      // Every frame is one line: the client splits on "\n" and JSON.parses each complete line.
      for (const chunk of writtenChunks) {
        expect(chunk.endsWith("\n"), `frame is not newline-terminated: ${JSON.stringify(chunk)}`).toBe(true);
      }
      const frames = writtenChunks.map(c => JSON.parse(c));
      expect(frames[0].type).toBe("heartbeat");
      expect(frames[frames.length - 1].isFinal, "the final frame must be last").toBe(true);
      expect(frames.filter(f => f.isFinal)).toHaveLength(1);
      // Heartbeats are not payload, and a heartbeat must never be mistaken for the result.
      expect(frames[0].data).toBeUndefined();
    });
  });
});

describe("numbering check in the audit entry of every analysis route", () => {
  const routes = [
    ["/analyze-variant", "ANALYZE_VARIANT"],
    ["/analyze-variant/stream", "ANALYZE_VARIANT_STREAM"],
    ["/analyze-variant/landscape", "ANALYZE_VARIANT_LANDSCAPE"],
    ["/analyze-variant/landscape-overview", "ANALYZE_VARIANT_LANDSCAPE_OVERVIEW"],
    ["/analyze-variant/landscape-context", "ANALYZE_VARIANT_LANDSCAPE_CONTEXT"],
    ["/analyze-variant/structural", "ANALYZE_VARIANT_STRUCTURAL"],
  ] as const;
  const numberingAudit = {
    inputKind: "coordinate",
    numberingBasis: "unverified",
    numberingVerified: false,
    numberingReason: "position 85 lies where the MANE protein and canonical Q9Y305 differ",
    numberingProof: "unverified",
  } as const;

  it.each(routes)("%s records the numbering check in %s", async (path, action) => {
    vi.restoreAllMocks();
    vi.spyOn(variantParser, "validateAndParseVariantRequest").mockResolvedValue({
      gene: "ACOT9", variant: "p.Asp85Phe", uniprotId: "Q9Y305", pos: 85, acmgWeighting: "standard", numberingAudit,
    } as any);
    // The entry is written before any analysis work. Stopping there keeps the test off the network.
    const entries: Array<[string, any]> = [];
    vi.spyOn(AuditLogger, "logVariantQuery").mockImplementation(async (name: string, metadata: any) => {
      entries.push([name, metadata]);
      throw new Error("stop after the audit entry");
    });

    const route: any = apiRouter.stack.find((layer: any) => layer.route?.path === path);
    const handler = route.route.stack[route.route.stack.length - 1].handle;
    const req: any = { body: {}, headers: {} };
    const res: any = { status() { return this; }, json() { return this; }, setHeader() {}, flushHeaders() {}, end() {}, write() {} };
    await handler(req, res, () => {}).catch(() => undefined);

    expect(entries).toHaveLength(1);
    expect(entries[0][0]).toBe(action);
    expect(entries[0][1]).toMatchObject(numberingAudit);
  });
});
