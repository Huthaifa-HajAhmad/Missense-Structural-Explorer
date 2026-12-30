import { useEffect, useRef, useState } from "react";
import { useApiClient } from "../apiClient";
import { useVariantAnalysisStore } from "../stores/useVariantAnalysisStore";
import {
  isUsableUniprotAccession,
  normalizeUniprotAccession
} from "../shared/uniprotAccession";

export interface ProteinSequenceState {
  sequence: string;
  isLoading: boolean;
  error: string | null;
}

function readStoredSequenceForAccession(
  state: ReturnType<typeof useVariantAnalysisStore.getState>,
  accession: string
): string | null {
  const cached = state.proteinSequence;
  if (cached && cached.accession === accession && cached.sequence) {
    return cached.sequence;
  }
  const meta = state.analysisState.result?.metadata;
  if (
    normalizeUniprotAccession(meta?.uniprotId) === accession &&
    typeof meta?.sequence === "string" &&
    meta.sequence.length > 0
  ) {
    return meta.sequence;
  }
  return null;
}

/**
 * Owns the UniProt sequence for the queried accession: reuses the sequence already present in the
 * store (published entry or analysis metadata), fetches it on cold misses, and subscribes while a
 * cold request is in flight so arriving metadata adopts immediately and aborts the duplicate HTTP
 * call.
 *
 * State is keyed by the normalized accession so a cross-protein prop switch never leaks a frame
 * from the previous protein.
 */
export function useProteinSequence(
  uniprotId: string | null | undefined
): ProteinSequenceState {
  const { fetchWithAuth } = useApiClient();
  // Held in a ref: the sequence follows the accession, not the auth session, so a token refresh
  // mid-analysis must not re-issue it.
  const fetchRef = useRef(fetchWithAuth);
  fetchRef.current = fetchWithAuth;

  const currentAccession = normalizeUniprotAccession(uniprotId);
  const currentUsable = Boolean(currentAccession && isUsableUniprotAccession(currentAccession));

  const [entry, setEntry] = useState<{ accession: string; sequence: string } | null>(() => {
    if (!currentUsable) return null;
    const initial = readStoredSequenceForAccession(useVariantAnalysisStore.getState(), currentAccession);
    return initial ? { accession: currentAccession, sequence: initial } : null;
  });
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const sequence = currentUsable
    ? entry?.accession === currentAccession
      ? entry.sequence
      : (readStoredSequenceForAccession(useVariantAnalysisStore.getState(), currentAccession) ?? "")
    : "";

  useEffect(() => {
    let active = true;
    let settled = false;
    let unsubscribe: (() => void) | null = null;
    const controller = new AbortController();
    const accession = normalizeUniprotAccession(uniprotId);

    const cleanupSubscription = () => {
      const unsub = unsubscribe;
      unsubscribe = null;
      if (unsub) unsub();
    };

    const adoptSequence = (value: string) => {
      setEntry((prev) =>
        prev?.accession === accession && prev.sequence === value
          ? prev
          : { accession, sequence: value }
      );
      const currentStore = useVariantAnalysisStore.getState();
      if (
        currentStore.proteinSequence?.accession !== accession ||
        currentStore.proteinSequence?.sequence !== value
      ) {
        currentStore.setProteinSequence(accession, value);
      }
    };

    if (!accession) {
      setEntry(null);
      useVariantAnalysisStore.getState().setProteinSequence("", "");
      setError(null);
      setIsLoading(false);
      return;
    }

    if (!isUsableUniprotAccession(accession)) {
      setEntry(null);
      useVariantAnalysisStore.getState().setProteinSequence("", "");
      setError("Invalid UniProt ID identifier.");
      setIsLoading(false);
      return;
    }

    const storedSeq = readStoredSequenceForAccession(useVariantAnalysisStore.getState(), accession);
    if (storedSeq) {
      adoptSequence(storedSeq);
      setError(null);
      setIsLoading(false);
      return;
    }

    setEntry((prev) => (prev?.accession === accession ? prev : null));
    setIsLoading(true);
    setError(null);

    unsubscribe = useVariantAnalysisStore.subscribe((state) => {
      if (!active || settled) return;
      const arrived = readStoredSequenceForAccession(state, accession);
      if (!arrived) return;
      settled = true;
      cleanupSubscription();
      controller.abort();
      adoptSequence(arrived);
      setError(null);
      setIsLoading(false);
    });

    void (async () => {
      try {
        const response = await fetchRef.current(
          `/api/v1/sequence/${encodeURIComponent(accession)}`,
          { signal: controller.signal, timeout: 10000 }
        );
        if (!active || settled || controller.signal.aborted) return;
        if (!response.ok) {
          throw new Error(`Failed to retrieve sequence data: ${response.statusText}`);
        }
        const data = await response.json();
        if (!active || settled || controller.signal.aborted) return;
        cleanupSubscription();
        const value = typeof data?.sequence === "string" ? data.sequence : "";
        if (value) {
          adoptSequence(value);
        } else {
          setEntry(null);
          useVariantAnalysisStore.getState().setProteinSequence(accession, "");
        }
      } catch (err: any) {
        if (!active || settled || controller.signal.aborted || err?.name === "AbortError") return;
        cleanupSubscription();
        console.warn("[UniProt] Unable to fetch sequence:", err);
        setEntry(null);
        useVariantAnalysisStore.getState().setProteinSequence(accession, "");
        setError("UniProt sequence data unavailable. Check network or server connection.");
      } finally {
        cleanupSubscription();
        if (active && !settled && !controller.signal.aborted) {
          setIsLoading(false);
        }
      }
    })();

    return () => {
      active = false;
      cleanupSubscription();
      controller.abort();
    };
  }, [uniprotId]);

  return { sequence, isLoading, error };
}
