/**
 * structure.ts — Structure-related routes:
 *   GET  /sequence/:uniprotId
 *   GET  /alphafold-pdb/:uniprotId
 *   POST /structural-diff
 *   POST /structure/multimer            the assembly, and on request either the provider complex or the LocalFold hand-off
 *   POST /structure/multimer/import     a complex model the reader folded in their browser
 *   (plus /ppi/*, /pdb/*, /biophysics/* — the file is grouped by resource, not exhaustively listed here)
 */
import { type Router } from "express";
import { sendError, validateUniProt, validateGene, validateVariant, AuditLogger, formatZodError, onClientDisconnect } from "../utils.ts";
import { z } from "zod";
import { structuralAlignRequestSchema } from "../../src/shared/contracts.ts";
import {
  fetchPdbHomologs,
  fetchUniprotSequence,
  fetchAlphafoldPdb,
  getResolvedAlphafoldVersion,
  fetchFullPdbEntry,
  fetchEntryForVariant,
} from "../services/external.ts";
import { resolveStructure } from "../services/structure/structure-resolver.ts";
import { registerStructureReference, type StructureReferenceIdentity } from "../services/structure/structure-reference-store.ts";
import { STRUCTURE_REF_HEADER } from "../../src/shared/structureRefs.ts";
import { runStructuralDiffInWorker, runAlignMutantToWtInWorker } from "../services/stability/biophysics-pool.ts";
import { requireSignInWhenAccountsOn } from "../auth/middleware.ts";
import {
  ALPHAFOLD_ABSENCE_HEADER,
  ALPHAFOLD_DB_MAX_MODELLED_AA,
  alphafoldDbCoverage,
  formatResidueCount,
} from "../../src/shared/alphafoldAvailability.ts";
import { CONFIG } from "../config.ts";
import { analyzeMultimerStructure, importMultimerModel } from "../services/structure/multimer.ts";
import { analyzePpiBinding, analyzeBindingShift } from "../services/external-api/ppi.ts";
import { governedFetch } from "../services/infra/http-client.ts";
import { credentialForCall, ownCredential, resolveCredential } from "../services/infra/credentials.ts";

export function registerStructureRoutes(apiRouter: Router, jsonParserRegular: any, jsonParserPdb: any): void {

  /**
   * Publishes the reference for the text this route is about to serve.
   *
   * Every PDB route that answers with coordinates announces which exact bytes it sent, so a later
   * pocket/nearest call can name them instead of uploading half a megabyte again — and, more
   * importantly, so that call cannot be answered from a different structure via the UniProt ladder.
   * The header is additive: a reader that ignores it keeps working exactly as before.
   */
  const publishStructureRef = (res: any, pdbText: string | null | undefined, identity: StructureReferenceIdentity): void => {
    const ref = registerStructureReference(pdbText, identity);
    if (ref) res.setHeader(STRUCTURE_REF_HEADER, ref);
  };

  apiRouter.get(["/homologs", "/homologs/"], requireSignInWhenAccountsOn, async (_req, res) => {
    res.json({ homologs: [] });
  });

  apiRouter.get("/pdb/entry/:pdbId", requireSignInWhenAccountsOn, async (req, res) => {
    const rawPdbId = (req.params.pdbId || "").trim();
    if (!rawPdbId || !/^[0-9a-zA-Z]{4}$/.test(rawPdbId)) {
      sendError(res, 400, "BAD_REQUEST", "Valid 4-character PDB ID required.");
      return;
    }
    const pdbId = rawPdbId.toUpperCase();

    // With the variant's accession, position and wild-type residue: the matching chain, renumbered
    // to UniProt when that can be verified. The headers say which numbering the text is in.
    const q = (req.query ?? {}) as Record<string, unknown>;
    if (q.uniprot !== undefined || q.pos !== undefined || q.wt !== undefined) {
      let uniprotId: string;
      try {
        uniprotId = validateUniProt(String(q.uniprot ?? ""));
      } catch (err: any) {
        sendError(res, 400, "BAD_REQUEST", err.message);
        return;
      }
      const pos = Number.parseInt(String(q.pos ?? ""), 10);
      const wt1 = String(q.wt ?? "").toUpperCase();
      if (!Number.isFinite(pos) || pos < 1 || !/^[ACDEFGHIKLMNPQRSTVWY]$/.test(wt1)) {
        sendError(res, 400, "BAD_REQUEST", "pos must be a positive residue number and wt a one-letter amino acid.");
        return;
      }
      try {
        const entry = await fetchEntryForVariant(pdbId, uniprotId, pos, wt1);
        if (!entry) {
          sendError(res, 404, "NOT_FOUND", `Could not retrieve PDB structure for ${pdbId} from RCSB.`);
          return;
        }
        res.setHeader("Content-Type", "text/plain");
        res.setHeader("X-Template-Source", "experimental");
        res.setHeader("X-Template-PdbId", pdbId);
        res.setHeader("X-Entry-Numbering", entry.numbering);
        if (entry.chainId) res.setHeader("X-Entry-Chain", entry.chainId);
        if (entry.mapping) res.setHeader("X-Entry-Mapping", entry.mapping);
        if (entry.unmappedResidues) res.setHeader("X-Entry-Unmapped", String(entry.unmappedResidues));
        if (entry.reason) res.setHeader("X-Entry-Reason", encodeURIComponent(entry.reason));
        publishStructureRef(res, entry.pdbText, {
          origin: "server",
          uniprotId,
          source: "experimental",
          pdbId,
          chainId: entry.chainId ?? undefined,
          numbering: entry.numbering,
          pos,
        });
        res.send(entry.pdbText);
      } catch (err: any) {
        console.error(`[PDB Entry Route] Error resolving ${pdbId} for ${uniprotId}:`, err);
        sendError(res, 502, "BAD_GATEWAY", `Failed retrieving PDB entry ${pdbId} from RCSB.`);
      }
      return;
    }

    try {
      const pdbText = await fetchFullPdbEntry(pdbId);
      if (!pdbText) {
        sendError(res, 404, "NOT_FOUND", `Could not retrieve PDB structure for ${pdbId} from RCSB.`);
        return;
      }
      res.setHeader("Content-Type", "text/plain");
      res.setHeader("X-Template-Source", "experimental");
      res.setHeader("X-Template-PdbId", pdbId);
      res.setHeader("X-Entry-Numbering", "author");
      publishStructureRef(res, pdbText, {
        origin: "server",
        source: "experimental",
        pdbId,
        numbering: "author",
      });
      res.send(pdbText);
    } catch (err: any) {
      console.error(`[PDB Entry Route] Error fetching ${pdbId}:`, err);
      sendError(res, 502, "BAD_GATEWAY", `Failed retrieving PDB entry ${pdbId} from RCSB.`);
    }
  });

  apiRouter.get(["/pdb", "/pdb/"], requireSignInWhenAccountsOn, async (_req, res) => {
    sendError(res, 400, "BAD_REQUEST", "UniProt accession ID required.");
  });

  apiRouter.get("/homologs/:uniprotId", requireSignInWhenAccountsOn, async (req, res) => {
    let validatedUniprot: string;
    try {
      validatedUniprot = validateUniProt(req.params.uniprotId);
    } catch (err: any) {
      sendError(res, 400, "BAD_REQUEST", err.message);
      return;
    }
    // Forward optional ?pos= so the result is coverage-filtered for the mutation site
    let pos: number | undefined;
    if (req.query.pos) {
      const parsedPos = parseInt(req.query.pos as string, 10);
      if (!isNaN(parsedPos)) pos = parsedPos;
    }
    try {
      const homologs = await fetchPdbHomologs(validatedUniprot, pos);
      res.json({ homologs });
    } catch (err: any) {
      console.warn(`[Homologs] Notice: Error or timeout fetching homologs for ${validatedUniprot}:`, err.message || err);
      // Homologs are optional progressive enhancements; return empty array with 200 OK so UI proceeds smoothly
      res.json({ homologs: [] });
    }
  });

  apiRouter.get("/sequence/:uniprotId", requireSignInWhenAccountsOn, async (req, res) => {
    let validatedUniprot: string;
    try {
      validatedUniprot = validateUniProt(req.params.uniprotId);
    } catch (err: any) {
      sendError(res, 400, "BAD_REQUEST", err.message);
      return;
    }
    try {
      const sequence = await fetchUniprotSequence(validatedUniprot);
      res.json({ sequence });
    } catch (err: any) {
      console.warn(`[Sequence] Could not fetch UniProt sequence for ${validatedUniprot}: ${err.message}.`);
      const reqId = req.headers["x-request-id"] as string;
      await AuditLogger.log("SEQUENCE_FETCH_FAILED", {
        reqId,
        uniprotId: validatedUniprot,
        message: err.message
      });
      sendError(res, 502, "BAD_GATEWAY", `Could not retrieve UniProt sequence for accession: ${validatedUniprot}. The UniProt REST API may be temporarily unavailable — please retry.`);
    }
  });

  /**
   * Shared PDB proxy handler used by both /alphafold-pdb/:uniprotId and /pdb/:uniprotId.
   * Uses the 3-tier resolveStructure() chain:
   *   Tier 1 → PDBe direct mapping (experimental)
   *   Tier 2 → EBI AlphaFold
   *   Tier 3 → RCSB sequence homolog (covers mutation pos, ≥30% identity)
   */
  const handlePdbProxy = async (req: any, res: any) => {
    let validatedUniprot: string;
    try {
      validatedUniprot = validateUniProt(req.params.uniprotId);
    } catch (err: any) {
      sendError(res, 400, "BAD_REQUEST", err.message);
      return;
    }

    let pos: number | undefined;
    if (req.query.pos) {
      const parsedPos = parseInt(req.query.pos as string, 10);
      if (!isNaN(parsedPos)) pos = parsedPos;
    }

    try {
      const resolved = await resolveStructure(validatedUniprot, pos);
      if (!resolved) {
        sendError(res, 502, "BAD_GATEWAY",
          `Could not load any structure for accession: ${validatedUniprot}. ` +
          `PDBe, AlphaFold EBI, and sequence homolog search all failed.`);
        return;
      }

      const { pdbText, provenance } = resolved;
      res.setHeader("Content-Type", "text/plain");
      res.setHeader("X-Template-Source", provenance.source);
      if (provenance.pdbId)       res.setHeader("X-Template-PdbId",      provenance.pdbId);
      if (provenance.chainId)     res.setHeader("X-Template-ChainId",    provenance.chainId);
      if (provenance.resolution != null)
                                  res.setHeader("X-Template-Resolution",  String(provenance.resolution));
      if (provenance.method)      res.setHeader("X-Template-Method",      provenance.method);
      if (provenance.identity != null)
                                  res.setHeader("X-Template-Identity",    String(provenance.identity));
      if (provenance.afdbVersion)
                                  res.setHeader("X-Template-AfdbVersion", provenance.afdbVersion);
      // Where a kept experimental chain departs from UniProt ("D86G (engineered mutation)"). JSON in a
      // header so a comment containing a comma cannot split the list; the viewer shows it, never
      // hides it. Capped: the array is bounded only by the chain length, and a proxy with a small
      // buffer would otherwise truncate (or reject) the whole response.
      if (provenance.sequenceDifferences?.length) {
        const shown = provenance.sequenceDifferences.slice(0, 20);
        const capped = shown.length < provenance.sequenceDifferences.length
          ? [...shown, `+${provenance.sequenceDifferences.length - shown.length} more`]
          : shown;
        res.setHeader("X-Template-Sequence-Differences", encodeURIComponent(JSON.stringify(capped)));
      }
      publishStructureRef(res, pdbText, {
        origin: "server",
        uniprotId: validatedUniprot,
        source: provenance.source,
        pdbId: provenance.pdbId,
        chainId: provenance.chainId,
        afdbVersion: provenance.afdbVersion,
        pos,
      });
      res.send(pdbText);
    } catch (err: any) {
      console.error("PDB Proxy error:", err);
      sendError(res, 500, "INTERNAL_SERVER_ERROR", "Failed proxying PDB structure.");
    }
  };

  apiRouter.get("/alphafold-pdb/:uniprotId", requireSignInWhenAccountsOn, async (req, res) => {
    let validatedUniprot: string;
    try {
      validatedUniprot = validateUniProt(req.params.uniprotId);
    } catch (err: any) {
      sendError(res, 400, "BAD_REQUEST", err.message);
      return;
    }

    try {
      const afData = await fetchAlphafoldPdb(validatedUniprot);
      if (!afData) {
        /**
         * A protein longer than AlphaFold DB's single-chain ceiling has no full-length model, so
         * this route could never have answered it: the absence is a property of the protein, not a
         * failed lookup. Name that cause (and mark it on the response) so the client falls back
         * quietly instead of reporting an upstream degradation on every visit.
         *
         * The length is read from UniProt's cached FASTA; if it cannot be read, the generic 404 is
         * sent unchanged and the absence stays unexplained rather than guessed.
         */
        let residues: number | null = null;
        try {
          const sequence = await fetchUniprotSequence(validatedUniprot);
          residues = sequence ? sequence.length : null;
        } catch (seqErr: any) {
          console.warn(`[AlphaFold Route] Could not read the length of ${validatedUniprot}: ${seqErr?.message ?? seqErr}`);
        }
        if (alphafoldDbCoverage(residues) === "beyond-limit") {
          res.setHeader(ALPHAFOLD_ABSENCE_HEADER, "beyond-length-limit");
          sendError(res, 404, "NOT_FOUND",
            `AlphaFold DB has no full-length model for ${validatedUniprot}: its ` +
            `${formatResidueCount(residues!)} aa sequence exceeds the database's ` +
            `${formatResidueCount(ALPHAFOLD_DB_MAX_MODELLED_AA)} aa single-chain limit.`);
          return;
        }
        sendError(res, 404, "NOT_FOUND", `Could not retrieve AlphaFold DB model for accession: ${validatedUniprot}.`);
        return;
      }
      const afdbVersion = getResolvedAlphafoldVersion(validatedUniprot);
      res.setHeader("Content-Type", "text/plain");
      res.setHeader("X-Template-Source", "alphafold");
      // Only a version the resolved URL actually names is announced; a hardcoded default would stamp
      // provenance with a version the bytes need not carry.
      if (afdbVersion) res.setHeader("X-Template-AfdbVersion", afdbVersion);
      publishStructureRef(res, afData, {
        origin: "server",
        uniprotId: validatedUniprot,
        source: "alphafold",
        afdbVersion,
      });
      res.send(afData);
    } catch (err: any) {
      console.error("[AlphaFold Route] Error:", err);
      sendError(res, 500, "INTERNAL_SERVER_ERROR", "Failed retrieving AlphaFold structure.");
    }
  });

  apiRouter.get("/pdb/:uniprotId", requireSignInWhenAccountsOn, handlePdbProxy);

  apiRouter.get("/sidecar-health", requireSignInWhenAccountsOn, async (req, res) => {
    const startTime = Date.now();
    const sidecarUrl = CONFIG.services.sidecarBaseUrl;
    const timeoutMs = CONFIG.timeouts.sidecarHealthCheckMs || 3000;
    const exposeInternals =
      !CONFIG.server.isProduction ||
      (req.principal?.kind === "user" && req.principal.user?.role === "admin");
    const safeBaseUrl = exposeInternals ? sidecarUrl : undefined;
    const remediation = exposeInternals
      ? {
          local: "python -m uv run --project tools python tools/model_server.py",
          oci: "export SIDECAR_URL=http://<oci-private-or-public-ip>:8000"
        }
      : undefined;
    try {
      // oxlint-disable-next-line no-restricted-globals -- health probe: must see the host's real state, even while the circuit breaker is open
      const response = await fetch(`${sidecarUrl}/health`, {
        signal: AbortSignal.timeout(timeoutMs)
      });
      const latencyMs = Date.now() - startTime;
      if (response.ok) {
        const data = await response.json() as any;
        res.json({
          reachable: true,
          baseUrl: safeBaseUrl,
          latencyMs,
          status: data.status || "healthy",
          modelLoaded: data.model_loaded ?? false,
          activeModels: data.active_models ?? 0
        });
        return;
      }
      res.json({
        reachable: false,
        baseUrl: safeBaseUrl,
        latencyMs,
        error: `Sidecar returned HTTP ${response.status}`,
        ...(remediation ? { remediation } : {})
      });
    } catch (err: any) {
      res.json({
        reachable: false,
        baseUrl: safeBaseUrl,
        latencyMs: Date.now() - startTime,
        error: exposeInternals
          ? (err.message || "Connection refused")
          : "Model server sidecar connection unavailable",
        ...(remediation ? { remediation } : {})
      });
    }
  });

  const validateJapanFoldKeySchema = z.object({
    apiKey: z.string().min(8).optional()
  });

  const structuralDiffSchema = z.object({
    wtPdb: z.string(),
    mutPdb: z.string(),
    pos: z.union([z.number(), z.string()]),
    chain: z.string()
  });

  apiRouter.post("/validate-japanfold-key", jsonParserRegular, async (req, res) => {
    const parseResult = validateJapanFoldKeySchema.safeParse(req.body);
    if (!parseResult.success) {
      sendError(res, 400, "BAD_REQUEST", formatZodError(parseResult.error));
      return;
    }
    try {
      const supplied =
        parseResult.data.apiKey ||
        (Array.isArray(req.headers["x-japanfold-api-key"])
          ? req.headers["x-japanfold-api-key"][0]
          : req.headers["x-japanfold-api-key"]);
      const token = ownCredential("japanfold", typeof supplied === "string" ? supplied : null);
      if (!token || typeof token !== "string" || token.trim().length < 8) {
        res.json({ valid: false, message: "Key format invalid (must be at least 8 characters)." });
        return;
      }

      try {
        const probeCredential = credentialForCall("japanfold", token.trim(), { charge: false });
        const testRes = await governedFetch(`${CONFIG.services.japanfoldBaseUrl}/v1/account`, {
          method: "GET",
          headers: {
            "Authorization": `Bearer ${token.trim()}`,
            "X-API-Key": token.trim(),
            "User-Agent": "MissenseResolve/1.0"
          },
          signal: AbortSignal.timeout(6000),
          credential: probeCredential
        });

        if (testRes.status === 200) {
          res.json({ valid: true, message: "JapanFold API key verified & active." });
          return;
        } else if (testRes.status === 401 || testRes.status === 403) {
          res.json({ valid: false, message: "Invalid or unauthorized JapanFold API key (HTTP 401/403)." });
          return;
        } else {
          res.json({ valid: false, message: `JapanFold verification returned unexpected HTTP ${testRes.status}.` });
          return;
        }
      } catch (netErr: any) {
        console.warn("[JapanFold Key Validation] Endpoint probe failed:", netErr?.message ?? netErr);
        res.json({ valid: false, message: "JapanFold endpoint unreachable (network timeout or connection error)." });
      }
    } catch (err: any) {
      console.warn("[JapanFold Key Validation] Unexpected error:", err?.message ?? err);
      res.json({ valid: false, message: "Validation failed." });
    }
  });

  apiRouter.post("/structural-diff", jsonParserPdb, async (req, res) => {
    const parseResult = structuralDiffSchema.safeParse(req.body);
    if (!parseResult.success) {
      sendError(res, 400, "BAD_REQUEST", formatZodError(parseResult.error));
      return;
    }
    try {
      const { wtPdb, mutPdb, pos, chain } = parseResult.data;
      const posVal = typeof pos === "string" ? parseInt(pos, 10) : pos;
      if (isNaN(posVal) || posVal <= 0) {
        sendError(res, 400, "BAD_REQUEST", "Position (pos) must be a positive number (> 0).");
        return;
      }
      const diff = await runStructuralDiffInWorker({ wtPdb, mutPdb, pos: posVal, chain });
      res.json(diff);
    } catch (error: any) {
      console.error("Structural diff endpoint failure:", error);
      sendError(res, 500, "INTERNAL_SERVER_ERROR", "Failed to compute structural difference.");
    }
  });

  apiRouter.post("/structural-align", jsonParserPdb, async (req, res) => {
    const parseResult = structuralAlignRequestSchema.safeParse(req.body);
    if (!parseResult.success) {
      sendError(res, 400, "BAD_REQUEST", formatZodError(parseResult.error));
      return;
    }
    try {
      const { pdb1, pdb2, targetIndex, alignmentScope } = parseResult.data;
      const posVal = targetIndex ?? 1;
      const alignResult = await runAlignMutantToWtInWorker({
        wtPdb: pdb1,
        mutPdb: pdb2,
        pos: posVal,
        chain: "A",
        alignmentScope: alignmentScope || "local"
      });
      const { alignedMutPdb, ...restAlignMetrics } = alignResult;
      res.json({
        alignedPdb: alignedMutPdb,
        metrics: {
          ...restAlignMetrics,
          // Compatibility renames for legacy or alternative readers
          localBackboneRmsd: alignResult.localWindowRmsd,
          maxCaDisplacement: alignResult.displacements && alignResult.displacements.length > 0
            ? Math.max(...alignResult.displacements.map((d: any) => d.displacement))
            : 0,
          deltaSasa: alignResult.sasaChange,
          sasaDiff: { delta: alignResult.sasaChange },
          hBondsDiff: { lostCount: alignResult.lostHBonds, gainedCount: alignResult.gainedHBonds },
          contactsDiff: { lostCount: alignResult.lostContacts, gainedCount: alignResult.gainedContacts }
        }
      });
    } catch (error: any) {
      console.error("Structural align endpoint failure:", error);
      sendError(res, 500, "INTERNAL_SERVER_ERROR", "Failed to align structures.");
    }
  });

  const multimerRequestSchema = z.object({
    gene: z.string().trim().min(1, "gene is required").max(30),
    variant: z.string().trim().min(3, "variant is required").max(50),
    uniprotId: z.string().trim().min(3, "uniprotId is required").max(20),
    // The complex model is a GPU job the reader asks for; without it the answer is the curated
    // assembly and the solved-structure interfaces alone.
    model: z.boolean().optional(),
    // The same chains as a job file for LocalFold, where the fold runs in the reader's browser.
    // Free, so it is offered without the GPU job above.
    handoff: z.boolean().optional()
  });

  /**
   * A model the reader folded themselves. The text is the file LocalFold saves (PDB), capped at 8 MB —
   * inside the 10 MB this route's body parser accepts, so an oversized file is refused by the schema
   * with its own message rather than by the parser. A wrong construct is refused in the payload
   * (status "failed" with the reason), because it is the reader's input to correct, not a malformed
   * request.
   */
  const multimerImportSchema = z.object({
    gene: z.string().trim().min(1, "gene is required").max(30),
    variant: z.string().trim().min(3, "variant is required").max(50),
    uniprotId: z.string().trim().min(3, "uniprotId is required").max(20),
    structure: z.string().min(1, "structure is required").max(8_000_000)
  });

  // Lookups only. The old body also took `wtPdb`/`mutPdb`/`chainA`/`chainB`; zod strips them now, so an
  // older client still gets partners and sites, and no binding value is computed from its PDB.
  const ppiBindingRequestSchema = z.object({
    gene: z.string().trim().min(1, "gene is required").max(30),
    variant: z.string().trim().min(3, "variant is required").max(50),
    uniprotId: z.string().trim().min(3).max(20).optional().nullable()
  });

  const ppiShiftRequestSchema = z.object({
    gene: z.string().trim().min(1, "gene is required").max(30),
    variant: z.string().trim().min(3, "variant is required").max(50),
    uniprotId: z.string().trim().min(3, "uniprotId is required").max(20),
    chains: z.array(z.object({
      id: z.string().trim().regex(/^[A-Z]$/, "Chain ids are single capital letters"),
      accession: z.string().trim().min(6).max(15),
      gene: z.string().trim().max(30).optional().nullable()
    })).min(2, "A complex needs at least two chains").max(4, "At most four chains are modelled").optional()
  });

  apiRouter.post("/structure/multimer", jsonParserRegular, async (req, res) => {
    const parseResult = multimerRequestSchema.safeParse(req.body);
    if (!parseResult.success) {
      sendError(res, 400, "BAD_REQUEST", formatZodError(parseResult.error));
      return;
    }
    let validGene: string, validVariant: string, validUniprot: string;
    try {
      validGene = validateGene(parseResult.data.gene);
      validVariant = validateVariant(parseResult.data.variant);
      validUniprot = validateUniProt(parseResult.data.uniprotId);
    } catch (err: any) {
      sendError(res, 400, "BAD_REQUEST", err?.message || "Invalid multimer request.");
      return;
    }
    const clientAbortController = new AbortController();
    // Detect disconnects on `res`: `req` 'close' fires as soon as the body is read.
    onClientDisconnect(res, () => clientAbortController.abort());
    try {
      const jfHeaderVal = req.headers?.["x-japanfold-api-key"];
      const japanfoldApiKey = resolveCredential("japanfold", Array.isArray(jfHeaderVal) ? jfHeaderVal[0] : jfHeaderVal).token;
      const result = await analyzeMultimerStructure(validGene, validVariant, validUniprot, clientAbortController.signal, {
        model: parseResult.data.model === true,
        handoff: parseResult.data.handoff === true,
        japanfoldApiKey,
      });
      res.json(result);
    } catch (err: any) {
      console.error("[Multimer Route] Failure:", err);
      sendError(res, 500, "INTERNAL_SERVER_ERROR", "Failed to analyze multimer structure.");
    }
  });

  apiRouter.post("/structure/multimer/import", jsonParserPdb, async (req, res) => {
    const parseResult = multimerImportSchema.safeParse(req.body);
    if (!parseResult.success) {
      sendError(res, 400, "BAD_REQUEST", formatZodError(parseResult.error));
      return;
    }
    let validGene: string, validVariant: string, validUniprot: string;
    try {
      validGene = validateGene(parseResult.data.gene);
      validVariant = validateVariant(parseResult.data.variant);
      validUniprot = validateUniProt(parseResult.data.uniprotId);
    } catch (err: any) {
      sendError(res, 400, "BAD_REQUEST", err?.message || "Invalid multimer import request.");
      return;
    }
    const clientAbortController = new AbortController();
    // The reader can navigate away while the assembly is re-read; stop the lookups with them.
    onClientDisconnect(res, () => clientAbortController.abort());
    try {
      const result = await importMultimerModel(
        validGene,
        validVariant,
        validUniprot,
        parseResult.data.structure,
        clientAbortController.signal
      );
      res.json(result);
    } catch (err: any) {
      console.error("[Multimer Import Route] Failure:", err);
      sendError(res, 500, "INTERNAL_SERVER_ERROR", "Failed to read the imported complex.");
    }
  });

  apiRouter.post("/ppi/binding-affinity", jsonParserPdb, async (req, res) => {
    const parseResult = ppiBindingRequestSchema.safeParse(req.body);
    if (!parseResult.success) {
      sendError(res, 400, "BAD_REQUEST", formatZodError(parseResult.error));
      return;
    }
    let validGene: string, validVariant: string, validUniprot: string | undefined;
    try {
      validGene = validateGene(parseResult.data.gene);
      validVariant = validateVariant(parseResult.data.variant);
      validUniprot = parseResult.data.uniprotId ? validateUniProt(parseResult.data.uniprotId) : undefined;
    } catch (err: any) {
      sendError(res, 400, "BAD_REQUEST", err?.message || "Invalid PPI binding-affinity request.");
      return;
    }
    const clientAbortController = new AbortController();
    // Detect disconnects on `res`: `req` 'close' fires as soon as the body is read.
    onClientDisconnect(res, () => clientAbortController.abort());
    try {
      const result = await analyzePpiBinding(validGene, validVariant, validUniprot, clientAbortController.signal);
      res.json(result);
    } catch (err: any) {
      console.error("[PPI Binding Affinity Route] Failure:", err);
      sendError(res, 500, "INTERNAL_SERVER_ERROR", "Failed to analyze PPI binding affinity.");
    }
  });

  apiRouter.post("/ppi/binding-shift", jsonParserRegular, async (req, res) => {
    const parseResult = ppiShiftRequestSchema.safeParse(req.body);
    if (!parseResult.success) {
      sendError(res, 400, "BAD_REQUEST", formatZodError(parseResult.error));
      return;
    }
    let validGene: string, validVariant: string, validUniprot: string;
    let chains: Array<{ id: string; accession: string; gene: string | null }>;
    try {
      validGene = validateGene(parseResult.data.gene);
      validVariant = validateVariant(parseResult.data.variant);
      validUniprot = validateUniProt(parseResult.data.uniprotId);
      chains = (parseResult.data.chains ?? []).map(c => ({ id: c.id, accession: validateUniProt(c.accession), gene: c.gene ?? null }));
    } catch (err: any) {
      sendError(res, 400, "BAD_REQUEST", err?.message || "Invalid PPI binding-shift request.");
      return;
    }
    const clientAbortController = new AbortController();
    onClientDisconnect(res, () => clientAbortController.abort());
    try {
      const result = await analyzeBindingShift(validGene, validVariant, validUniprot, chains, clientAbortController.signal);
      res.json(result);
    } catch (err: any) {
      console.error("[PPI Binding Shift Route] Failure:", err);
      sendError(res, 500, "INTERNAL_SERVER_ERROR", "Failed to estimate the binding change.");
    }
  });
}
