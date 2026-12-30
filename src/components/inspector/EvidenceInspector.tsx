import React, { Suspense, useEffect } from "react";
import type { AnalysisResult, PocketResult } from "../../types";
import { evidenceTab, findEvidenceTab, type EvidenceTabId } from "../../shared/evidenceTabs";
import { lazyWithRetry } from "../../lib/utils";
import { ErrorBoundary } from "../ErrorBoundary";
import SplicingRail from "./SplicingRail";
import { FunctionRail } from "./FunctionRail";
import { PopulationRail } from "./PopulationRail";
import { InterfacesRail } from "./InterfacesRail";
import { PredictorsRail } from "./PredictorsRail";
import { normalizeEvidenceTab } from "../evidence/types";
import ResidueShiftInspector from "./ResidueShiftInspector";

const loadEvidenceContextRail = () =>
  import("./EvidenceContextRail").then(m => ({ default: m.EvidenceContextRail }));
const loadAlphaGenomeRail = () =>
  import("./AlphaGenomeRail").then(m => ({ default: m.AlphaGenomeRail }));

const LAZY_EVIDENCE_RAIL_LOADERS: ReadonlyArray<() => Promise<unknown>> = [
  loadEvidenceContextRail,
  loadAlphaGenomeRail,
];

const EvidenceContextRail = lazyWithRetry(loadEvidenceContextRail, "EvidenceContextRail");
const AlphaGenomeRail = lazyWithRetry(loadAlphaGenomeRail, "AlphaGenomeRail");

/**
 * The props the heavier rails need beyond the payload. They are flat (not one object) so the
 * `React.memo` below still compares them one by one.
 */
interface EvidenceInspectorProps {
  analysisResult: AnalysisResult | null;
  activeEvidenceTab?: string;
  isBiophysicalLoading?: boolean;
  computedPocket?: PocketResult | null;
  isPocketLoading?: boolean;
  pocketError?: string | null;
  isNarrativeLoading?: boolean;
  onRetryPocket?: () => void | Promise<void>;
  onRetryNarrative?: () => void | Promise<void>;
}

type RailProps = Omit<EvidenceInspectorProps, "analysisResult" | "activeEvidenceTab"> & { analysisResult: AnalysisResult };

/**
 * One rail per Evidence tab, and the ONLY place the routing lives.
 *
 * It used to be split: `ViewInspector` routed splicing, structure and a third tab, this file routed
 * the rest, its own `structure` branch could never render, and an unknown id fell through to a
 * "placeholder telemetry" box. The map is keyed by the registry's id type, so a new tab does not
 * build until it has a rail; an unrecognised id falls back to Population, as the tab body does.
 */
const RAILS: Record<EvidenceTabId, (p: RailProps) => React.ReactNode> = {
  clinical: p => <PopulationRail analysisResult={p.analysisResult} />,
  "gene-disease": p => <EvidenceContextRail analysisResult={p.analysisResult} expression={false} species={false} />,
  "expression-models": p => <EvidenceContextRail analysisResult={p.analysisResult} expression species={false} />,
  "species-models": p => <EvidenceContextRail analysisResult={p.analysisResult} expression={false} species />,
  function: p => <FunctionRail analysisResult={p.analysisResult} />,
  predictors: p => <PredictorsRail analysisResult={p.analysisResult} />,
  alphagenome: p => <AlphaGenomeRail analysisResult={p.analysisResult} isBiophysicalLoading={p.isBiophysicalLoading} />,
  splicing: p => <SplicingRail analysisResult={p.analysisResult} isBiophysicalLoading={p.isBiophysicalLoading} />,
  structure: p => (
    <ResidueShiftInspector
      analysisResult={p.analysisResult}
      computedPocket={p.computedPocket}
      isPocketLoading={p.isPocketLoading}
      pocketError={p.pocketError}
      isBiophysicalLoading={p.isBiophysicalLoading}
      isNarrativeLoading={p.isNarrativeLoading}
      onRetryPocket={p.onRetryPocket}
      onRetryNarrative={p.onRetryNarrative}
    />
  ),
  interfaces: p => <InterfacesRail analysisResult={p.analysisResult} />,
};

export const EvidenceInspector: React.FC<EvidenceInspectorProps> = ({
  analysisResult,
  activeEvidenceTab = "clinical",
  ...rest
}) => {
  useEffect(() => {
    if ("vi" in globalThis || typeof window === "undefined") return;
    const warm = () => {
      void Promise.allSettled(LAZY_EVIDENCE_RAIL_LOADERS.map((load) => load()));
    };
    const win = window as Window & {
      requestIdleCallback?: (callback: () => void) => number;
      cancelIdleCallback?: (handle: number) => void;
    };
    if (typeof win.requestIdleCallback === "function") {
      const idleId = win.requestIdleCallback(warm);
      return () => {
        win.cancelIdleCallback?.(idleId);
      };
    }
    const timerId = window.setTimeout(warm, 150);
    return () => window.clearTimeout(timerId);
  }, []);

  if (!analysisResult) {
    return (
      <p className="text-xs text-cs-text-muted p-2">
        No analysis loaded. Run a variant query to see how this evidence was traced.
      </p>
    );
  }
  const tab = findEvidenceTab(normalizeEvidenceTab(activeEvidenceTab?.toLowerCase() || "clinical"))?.id ?? "clinical";
  return (
    <div className="flex flex-col gap-4 text-xs font-sans" data-evidence-rail={tab}>
      <ErrorBoundary key={tab} name={`${evidenceTab(tab).label} inspector`}>
        <Suspense
          fallback={
            <div role="status" aria-busy="true" data-inspector-suspending className="py-4 text-xs text-cs-text-muted">
              Loading inspector…
            </div>
          }
        >
          {RAILS[tab]({ ...rest, analysisResult })}
        </Suspense>
      </ErrorBoundary>
    </div>
  );
};

export default React.memo(EvidenceInspector);
