import React from "react";
import { AlertTriangle, RotateCcw, X } from "lucide-react";
import type { RunFailureGuide } from "../shared/sourceFailure";

interface RunFailureNoticeProps {
  /** Null when nothing is known about the cause; `error` is shown instead. */
  guide: RunFailureGuide | null;
  error: string;
  /** Null when the form no longer holds the query that failed. */
  onRetry: (() => void) | null;
  onDismiss: () => void;
}

/** Says why a run stopped, and offers another attempt when one can succeed. */
export default function RunFailureNotice({ guide, error, onRetry, onDismiss }: RunFailureNoticeProps) {
  return (
    <div
      role="alert"
      aria-live="polite"
      data-testid="general-error-prompt"
      className="rounded-lg border px-4 py-3 flex flex-col gap-2 transition-colors"
      style={{
        borderColor: "var(--cs-border-danger, #fca5a5)",
        background: "var(--cs-bg-danger-subtle, rgba(239, 68, 68, 0.05))",
      }}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-[var(--cs-text-danger, #dc2626)] shrink-0" aria-hidden="true" />
          <span className="text-[13px] font-semibold text-[var(--cs-text-primary)]">{guide?.title ?? "Analysis failed"}</span>
        </div>
        <button
          type="button"
          onClick={onDismiss}
          className="text-cs-text-secondary hover:text-cs-text-primary text-[12px] p-1 -mr-1 -mt-1 cursor-pointer rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--cs-accent-clay)]"
          title="Dismiss notification"
          aria-label="Dismiss notification"
        >
          <X className="w-4 h-4" />
        </button>
      </div>
      <p className="text-[12px] leading-relaxed text-[var(--cs-text-secondary)]">
        {guide?.message ?? error.replace(/^Analysis query error:\s*/i, "")}
      </p>
      {guide?.canRetry && onRetry && (
        <button
          type="button"
          onClick={onRetry}
          className="self-start inline-flex items-center gap-1.5 px-2.5 py-1 rounded text-[12px] font-medium bg-cs-surface border border-cs-border text-cs-text-primary hover:border-cs-accent-clay hover:text-cs-accent-clay transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--cs-accent-clay)]"
        >
          <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" /> Try again
        </button>
      )}
    </div>
  );
}
