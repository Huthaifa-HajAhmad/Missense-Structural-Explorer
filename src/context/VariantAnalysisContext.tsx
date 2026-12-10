import React from "react";

/**
 * Backward-compatible Provider shell.
 * Store slices live canonically in `src/stores/useVariantAnalysisStore.ts`.
 */
export function VariantAnalysisProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  return <>{children}</>;
}
