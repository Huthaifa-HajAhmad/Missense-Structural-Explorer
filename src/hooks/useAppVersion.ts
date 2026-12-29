import { useEffect, useState } from "react";
import { getCachedAppVersion, readAppVersion } from "../lib/appVersionWatch";
import type { VersionData } from "../types/diagnostics";

/** null while the request runs; "unavailable" when the server did not answer with a version. */
export type AppVersion = VersionData | null | "unavailable";

/** The running version. Shares the startup `/api/v1/version` reading so showing a version does not run health checks or repeat fetches. */
export function useAppVersion(): AppVersion {
  const [version, setVersion] = useState<AppVersion>(() => getCachedAppVersion());
  useEffect(() => {
    const cached = getCachedAppVersion();
    if (cached !== null) {
      setVersion(cached);
      return;
    }
    let cancelled = false;
    void readAppVersion().then(next => {
      if (!cancelled) setVersion(next);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  return version;
}

/** "v1.2.0 · production", or a plain word while loading or when the version is not known. */
export function versionLabel(version: AppVersion): string {
  if (version === null) return "…";
  if (version === "unavailable") return "Version unavailable";
  return `v${version.version}${version.env ? ` · ${version.env}` : ""}`;
}
