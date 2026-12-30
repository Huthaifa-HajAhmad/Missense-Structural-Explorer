import { useCallback, useEffect, useRef, useState } from "react";
import type { MultimerData, MultimerHandoff, PpiBindingData, PpiBindingShift } from "../../../shared/contracts";
import { useApiClient, extractErrorMessage } from "../../../apiClient";
import { useVariantAnalysisStore } from "../../../stores/useVariantAnalysisStore";
import { getDeduplicatedPromise } from "../../../variantAnalysisUtils";
import { setCachedVariant } from "../../../services/pipeline/variantCache";
import { isStaleAssembly, isStalePpi, type LoadState } from "../../../shared/interfacesEvidence";
import { CLIENT_LOCALFOLD_REQUEST_BUDGET_MS } from "../../../shared/multimerHandoff";
import { CLIENT_PPI_LOOKUP_BUDGET_MS } from "../../../shared/timeouts";
import { publishInterfacesLive } from "./interfacesLive";

/**
 * useInterfacesData — the three requests behind the Interfaces & PPI tab, each scoped to the
 * (gene, variant) it was issued for so a late answer for the previous variant never paints this one.
 *
 *   assembly  POST /structure/multimer            curated assembly + solved interfaces. Cheap; read on
 *                                                  open (the pipeline usually has it already).
 *             POST /structure/multimer {model}    the Boltz-2 complex: ON REQUEST. A job that outlives
 *                                                  one request answers "running" and is asked again
 *                                                  every POLL_MS while the tab is open; the server
 *                                                  resumes the same job, it never submits a second.
 *             POST /structure/multimer {handoff}  the same chains as a job file for LocalFold, where the
 *                                                  fold runs in the reader's browser for nothing. No
 *                                                  job starts anywhere; the file is downloaded here.
 *   import    POST /structure/multimer/import      a model the reader folded in LocalFold, read back as
 *                                                  this variant's complex (contacts measured from it).
 *   lookups   POST /ppi/binding-affinity           partners, IntAct methods, STRING lists, sites.
 *   binding   POST /ppi/binding-shift              DDMut-PPI on a wild-type complex: ON REQUEST, and
 *                                                  followed the same way while it is "running".
 *
 * A stored payload that predates per-structure support or the IntAct/STRING fields is re-read, not
 * rendered: those payloads carried the counts this tab exists to correct.
 */

const POLL_MS = 15000;

type Keyed<T> = { key: string; status: LoadState; data: T | null; message?: string };

function patchResult(gene: string, variant: string, patch: Record<string, unknown>) {
  const state = useVariantAnalysisStore.getState().analysisState;
  const meta = state?.result?.metadata;
  if (meta?.gene !== gene || meta?.variant !== variant) return;
  useVariantAnalysisStore.getState().setAnalysisState((prev: any) => (prev?.result ? { ...prev, result: { ...prev.result, ...patch } } : prev));
  const current = useVariantAnalysisStore.getState().analysisState?.result;
  if (current && meta?.uniprotId) setCachedVariant(gene, variant, meta.uniprotId, { analysisResult: current });
}

const CANONICAL_UNIPROT_RE = /^([OPQ][0-9][A-Z0-9]{3}[0-9]|[A-NR-Z][0-9]([A-Z][A-Z0-9]{2}[0-9]){1,2})$/i;

function validShiftChains(
  rawChains: MultimerData["chains"] | undefined,
  uniprotId: string,
): Array<{ id: string; accession: string; gene: string | null }> | undefined {
  if (!Array.isArray(rawChains) || rawChains.length < 2 || rawChains.length > 4) return undefined;
  const firstId = typeof rawChains[0]?.id === "string" ? rawChains[0].id.trim() : "";
  const firstAcc = typeof rawChains[0]?.accession === "string" ? rawChains[0].accession.trim() : "";
  if (firstId !== "A" || firstAcc.toUpperCase() !== uniprotId.trim().toUpperCase()) return undefined;
  const normalized: Array<{ id: string; accession: string; gene: string | null }> = [];
  for (const c of rawChains) {
    if (!c || typeof c.id !== "string" || typeof c.accession !== "string") return undefined;
    const id = c.id.trim();
    const accession = c.accession.trim();
    if (!/^[A-Z]$/.test(id) || !CANONICAL_UNIPROT_RE.test(accession)) return undefined;
    if (c.gene != null && typeof c.gene !== "string") return undefined;
    const gene = c.gene == null ? null : c.gene.trim();
    if (gene !== null && gene.length > 30) return undefined;
    normalized.push({ id, accession, gene });
  }
  return normalized;
}

export function useInterfacesData(result: any) {
  const gene: string | undefined = result?.metadata?.gene;
  const variant: string | undefined = result?.metadata?.variant;
  const uniprotId: string | undefined = result?.metadata?.uniprotId;
  const key = gene && variant ? `${gene}|${variant}` : null;
  const { fetchWithAuth } = useApiClient();

  // ── Assembly (and the model, when asked) ──────────────────────────────
  const storedAsm = (result?.multimerData ?? null) as MultimerData | null;
  const freshStoredAsm = storedAsm && !isStaleAssembly(storedAsm) ? storedAsm : null;
  const [asm, setAsm] = useState<Keyed<MultimerData> | null>(null);
  const [modelRequested, setModelRequested] = useState<string | null>(null);
  const asmRef = useRef<Keyed<MultimerData> | null>(asm);
  useEffect(() => {
    asmRef.current = asm;
  }, [asm]);
  const freshStoredAsmRef = useRef<MultimerData | null>(freshStoredAsm);
  useEffect(() => {
    freshStoredAsmRef.current = freshStoredAsm;
  }, [freshStoredAsm]);

  const fetchAssembly = useCallback(
    async (model: boolean, signal?: AbortSignal) => {
      if (!gene || !variant || !uniprotId || !key) return;
      if (model) setModelRequested(key);
      setAsm(prev => ({ key, status: "loading", data: prev?.key === key ? prev.data : null }));
      try {
        const run = async () => {
          const response = await fetchWithAuth("/api/v1/structure/multimer", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ gene, variant, uniprotId, ...(model ? { model: true } : {}) }),
            signal,
          });
          if (!response.ok) throw new Error(await extractErrorMessage(response, "The assembly service did not answer."));
          return (await response.json()) as MultimerData;
        };
        // The lookups-only request shares the pipeline's key, so the two never run twice.
        const next = model ? await run() : await getDeduplicatedPromise(`multimer_${gene}_${variant}_${uniprotId}`, run, signal);
        if (!next || signal?.aborted) return;
        asmRef.current = { key, status: "ready", data: next };
        setAsm({ key, status: "ready", data: next });
        if (next.status !== "running") setModelRequested(null);
        patchResult(gene, variant, { multimerData: next });
      } catch (err: any) {
        if (err?.name === "AbortError" || signal?.aborted) return;
        if (model) setModelRequested(null);
        setAsm(prev => ({ key, status: "error", data: prev?.key === key ? prev.data : null, message: err?.message || "The assembly service did not answer." }));
      }
    },
    [gene, variant, uniprotId, key, fetchWithAuth]
  );

  useEffect(() => {
    if (!key) return;
    if (freshStoredAsm) {
      setAsm({ key, status: "ready", data: freshStoredAsm });
      return;
    }
    const controller = new AbortController();
    void fetchAssembly(false, controller.signal);
    return () => controller.abort();
    // Deliberately not `freshStoredAsm` itself: every answer is written back to the store, which hands
    // this hook a new object each time, and depending on the object would re-run this effect (and
    // re-read the assembly) after every write. Only "is there a usable stored payload" matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, Boolean(freshStoredAsm), fetchAssembly]);

  // ── LocalFold: the same fold, in the reader's browser ─────────────────
  //
  // There is no endpoint to call: Boltz-2 runs in the page at localfold.org, on WebGPU. The app hands
  // over the job file and reads the saved model back. Neither call starts anything on a provider, so
  // neither is gated behind the GPU-job request above.
  const [handoffBusy, setHandoffBusy] = useState(false);
  const [importBusy, setImportBusy] = useState(false);
  const [localFoldError, setLocalFoldError] = useState<string | null>(null);

  // The key every answer must still belong to: these two calls are not keyed state like `asm`, and a
  // reply that lands after the reader switched variants must be dropped, not painted on the new one.
  // Assigned in an effect, not during render: a render that never commits must not move the guard.
  const keyRef = useRef(key);
  useEffect(() => { keyRef.current = key; }, [key]);

  // Shared controller aborted on variant switch or unmount for user-initiated requests (`handoff`,
  // `import`, explicit `requestShift`), so stale network responses cannot write into the next variant.
  const actionControllerRef = useRef<AbortController | null>(null);
  useEffect(() => {
    actionControllerRef.current?.abort();
    const next = new AbortController();
    actionControllerRef.current = next;
    return () => {
      next.abort();
      if (actionControllerRef.current === next) actionControllerRef.current = null;
    };
  }, [key]);

  useEffect(() => { setLocalFoldError(null); }, [key]);

  const requestHandoff = useCallback(async (): Promise<MultimerHandoff | null> => {
    if (!gene || !variant || !uniprotId || !key) return null;
    const startedFor = key;
    const signal = actionControllerRef.current?.signal;
    setHandoffBusy(true);
    setLocalFoldError(null);
    try {
      const response = await fetchWithAuth("/api/v1/structure/multimer", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ gene, variant, uniprotId, handoff: true }),
        timeout: CLIENT_LOCALFOLD_REQUEST_BUDGET_MS,
        signal,
      });
      if (!response.ok) throw new Error(await extractErrorMessage(response, "The assembly service did not answer."));
      const data = (await response.json()) as MultimerData;
      if (signal?.aborted || keyRef.current !== startedFor) return null;
      if (!data.handoff) throw new Error("This assembly has no complex to fold, so there is nothing to hand over.");
      // Deliberately not written back to the store: a job file is something the reader saved, and
      // carrying it inside every cached analysis would persist a file nobody renders.
      return data.handoff;
    } catch (err: any) {
      if (err?.name === "AbortError" || signal?.aborted) return null;
      if (keyRef.current === startedFor) setLocalFoldError(err?.message || "The job file could not be prepared.");
      return null;
    } finally {
      // Always clear: the flag is not per-variant, so leaving it set would strand the next variant's
      // button as "busy" forever.
      setHandoffBusy(false);
    }
  }, [gene, variant, uniprotId, key, fetchWithAuth]);

  const importLocalFoldModel = useCallback(async (structure: string): Promise<boolean> => {
    if (!gene || !variant || !uniprotId || !key) return false;
    const startedFor = key;
    const signal = actionControllerRef.current?.signal;
    setImportBusy(true);
    setLocalFoldError(null);
    try {
      const response = await fetchWithAuth("/api/v1/structure/multimer/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ gene, variant, uniprotId, structure }),
        timeout: CLIENT_LOCALFOLD_REQUEST_BUDGET_MS,
        signal,
      });
      if (signal?.aborted || keyRef.current !== startedFor) return false;
      if (!response.ok) {
        setLocalFoldError(await extractErrorMessage(response, "That model could not be read."));
        return false;
      }
      const data = (await response.json()) as MultimerData;
      if (signal?.aborted || keyRef.current !== startedFor) return false;
      // A refusal is the reader's file to fix (wrong chains, mmCIF, not this construct). It must NOT
      // replace a model the tab already holds: one mistyped file used to cost the reader a whole fold,
      // because the refusal was stored before this check.
      if (data.status !== "success") {
        setLocalFoldError(data.error ?? "That model was not read for this variant.");
        return false;
      }
      // Keep solved-interface evidence the tab already had if re-reading it upstream failed this time.
      const previous = asmRef.current?.key === key ? asmRef.current.data : null;
      const merged = previous?.experimental && data.experimental?.status !== "ok"
        ? { ...data, experimental: previous.experimental }
        : data;
      asmRef.current = { key, status: "ready", data: merged };
      setAsm({ key, status: "ready", data: merged });
      patchResult(gene, variant, { multimerData: merged });
      return true;
    } catch (err: any) {
      if (err?.name === "AbortError" || signal?.aborted) return false;
      if (keyRef.current === startedFor) setLocalFoldError(err?.message || "That model could not be read.");
      return false;
    } finally {
      setImportBusy(false);
    }
  }, [gene, variant, uniprotId, key, fetchWithAuth]);


  // ── Lookups ──────────────────────────────────────────────────────────
  const storedPpi = (result?.ppiBindingData ?? null) as PpiBindingData | null;
  const freshStoredPpi = storedPpi && storedPpi.gene === gene && storedPpi.variant === variant && !isStalePpi(storedPpi) ? storedPpi : null;
  const [ppi, setPpi] = useState<Keyed<PpiBindingData> | null>(null);

  const fetchLookups = useCallback(
    async (signal?: AbortSignal) => {
      if (!gene || !variant || !key) return;
      setPpi(prev => ({ key, status: "loading", data: prev?.key === key ? prev.data : null }));
      try {
        const run = async () => {
          const response = await fetchWithAuth("/api/v1/ppi/binding-affinity", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ gene, variant, uniprotId }),
            timeout: CLIENT_PPI_LOOKUP_BUDGET_MS,
            signal,
          });
          if (!response.ok) throw new Error(await extractErrorMessage(response, "The interaction lookups did not answer."));
          return (await response.json()) as PpiBindingData;
        };
        // Shares the pipeline prefetch's key (`fetchProgressivePpi`), so a tab opened while the
        // prefetch is still in flight joins that request instead of issuing a second one.
        const data = await getDeduplicatedPromise(`ppi_${gene}_${variant}_${uniprotId}`, run, signal);
        if (signal?.aborted) return;
        setPpi({ key, status: "ready", data });
        patchResult(gene, variant, { ppiBindingData: data });
      } catch (err: any) {
        if (err?.name === "AbortError" || signal?.aborted) return;
        setPpi({ key, status: "error", data: null, message: err?.message || "The interaction lookups did not answer." });
      }
    },
    [gene, variant, uniprotId, key, fetchWithAuth]
  );

  useEffect(() => {
    if (!key) return;
    if (freshStoredPpi) {
      setPpi({ key, status: "ready", data: freshStoredPpi });
      return;
    }
    const controller = new AbortController();
    void fetchLookups(controller.signal);
    return () => controller.abort();
    // Same reason as the assembly effect above: depend on whether a usable payload exists, not on the
    // object the store re-creates after each write.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, Boolean(freshStoredPpi), fetchLookups]);

  // ── Binding change ───────────────────────────────────────────────────
  const storedShift = (result?.ppiBindingShift ?? null) as PpiBindingShift | null;
  const storedShiftForVariant = storedShift && storedShift.gene === gene && storedShift.variant === variant ? storedShift : null;
  const [shift, setShift] = useState<Keyed<PpiBindingShift> | null>(null);

  const requestShift = useCallback(async (signal?: AbortSignal) => {
    if (!key || !gene || !variant || !uniprotId) return;
    const startedFor = key;
    const effectiveSignal = signal ?? actionControllerRef.current?.signal;
    setShift({ key, status: "loading", data: null });
    try {
      const matchesTarget = (d: MultimerData | null | undefined): d is MultimerData =>
        Boolean(
          d &&
            d.gene === gene &&
            typeof d.uniprotId === "string" &&
            d.uniprotId.trim().toUpperCase() === uniprotId.trim().toUpperCase(),
        );
      const liveCandidate = asmRef.current?.key === key && asmRef.current.data ? asmRef.current.data : null;
      const storedCandidate = freshStoredAsmRef.current;
      const sourceAsm = matchesTarget(liveCandidate)
        ? liveCandidate
        : matchesTarget(storedCandidate)
          ? storedCandidate
          : null;
      const chains = validShiftChains(sourceAsm?.chains, uniprotId);
      const response = await fetchWithAuth("/api/v1/ppi/binding-shift", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(chains ? { gene, variant, uniprotId, chains } : { gene, variant, uniprotId }),
        signal: effectiveSignal,
      });
      if (effectiveSignal?.aborted || keyRef.current !== startedFor) return;
      if (!response.ok) {
        setShift({ key, status: "error", data: null, message: await extractErrorMessage(response, "The binding change could not be estimated.") });
        return;
      }
      const data = (await response.json()) as PpiBindingShift;
      if (effectiveSignal?.aborted || keyRef.current !== startedFor) return;
      setShift({ key, status: "ready", data });
      patchResult(gene, variant, { ppiBindingShift: data });
    } catch (err: any) {
      if (err?.name === "AbortError" || effectiveSignal?.aborted || keyRef.current !== startedFor) return;
      setShift({ key, status: "error", data: null, message: err?.message || "The binding change could not be estimated." });
    }
  }, [key, gene, variant, uniprotId, fetchWithAuth]);

  // ── Follow running jobs while the tab is open ────────────────────────
  const activeAsm = asm && asm.key === key ? asm : null;
  const activeShift = shift && shift.key === key ? shift : null;
  const asmData = activeAsm?.data ?? freshStoredAsm;
  const shiftData = activeShift?.data ?? storedShiftForVariant;
  const asmRunning = asmData?.status === "running" && activeAsm?.status !== "loading";
  const shiftRunning = shiftData?.status === "running" && activeShift?.status !== "loading";
  const timers = useRef<{ asm?: ReturnType<typeof setTimeout>; shift?: ReturnType<typeof setTimeout> }>({});
  useEffect(() => {
    if (!asmRunning) return;
    const controller = new AbortController();
    timers.current.asm = setTimeout(() => void fetchAssembly(true, controller.signal), POLL_MS);
    return () => {
      clearTimeout(timers.current.asm);
      controller.abort();
    };
  }, [asmRunning, fetchAssembly]);
  useEffect(() => {
    if (!shiftRunning) return;
    const controller = new AbortController();
    timers.current.shift = setTimeout(() => void requestShift(controller.signal), POLL_MS);
    return () => {
      clearTimeout(timers.current.shift);
      controller.abort();
    };
  }, [shiftRunning, requestShift]);

  const activePpi = ppi && ppi.key === key ? ppi : null;

  const assemblyStatus = (activeAsm?.status ?? (freshStoredAsm ? "ready" : "loading")) as LoadState;
  const assemblyError = activeAsm?.status === "error" ? activeAsm.message ?? null : null;
  const ppiStatus = (activePpi?.status ?? (freshStoredPpi ? "ready" : "loading")) as LoadState;
  const ppiError = activePpi?.status === "error" ? activePpi.message ?? null : null;
  const shiftLoading = activeShift?.status === "loading";
  const shiftError = activeShift?.status === "error" ? activeShift.message ?? null : null;
  const modelRequestedForKey = modelRequested === key;

  // Publish the LIVE status the tab is rendering from, so the rail reads the same readiness instead
  // of inferring it from the stored result (see `interfacesLive.ts`). Errors are published too: a
  // failed lookup is never written to the store, and the rail must say failed, not "Running" forever.
  useEffect(() => {
    publishInterfacesLive({ key, assemblyStatus, assemblyError, ppiStatus, ppiError, shiftLoading, shiftError, modelRequested: modelRequestedForKey });
  }, [key, assemblyStatus, assemblyError, ppiStatus, ppiError, shiftLoading, shiftError, modelRequestedForKey]);

  return {
    assembly: asmData,
    assemblyStatus,
    assemblyError,
    modelRequested: modelRequestedForKey,
    ppi: activePpi?.data ?? freshStoredPpi,
    ppiStatus,
    ppiError,
    shift: shiftData,
    shiftLoading,
    shiftError,
    requestModel: () => void fetchAssembly(true),
    retryAssembly: () => void fetchAssembly(false),
    retryLookups: () => void fetchLookups(),
    requestShift: () => void requestShift(),
    // LocalFold: the job file, and the model the reader brings back.
    requestHandoff,
    importLocalFoldModel,
    handoffBusy,
    importBusy,
    localFoldError,
  };
}
