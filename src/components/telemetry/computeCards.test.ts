import { describe, expect, it } from "vitest";
import { foldxCard } from "./computeCards";
import type { ServiceCardContext } from "./serviceCardModel";
import type { DiagnosticsData } from "../../types/diagnostics";

/** A server whose FoldX build is past its date. */
const expired = {
  binaryFound: true, rotabasePresent: true, box64Required: false, box64Present: false,
  buildExpiry: "2026-12-31", buildExpired: true,
};

function card(foldxDetail: NonNullable<DiagnosticsData["foldxDetail"]>) {
  return foldxCard({
    diagnostics: { foldxReady: false, foldxDetail } as DiagnosticsData,
    capabilities: null,
    isLoaded: true,
    isChecking: false,
    noReadout: false,
  } as ServiceCardContext);
}

describe("foldxCard when the server's FoldX has expired", () => {
  it("says FoldX runs on the reader's computer when one can run it", () => {
    const row = card({ ...expired, availableViaAgent: true });
    expect(row.state).toBe("connected");
    expect(row.emphasis).toBeUndefined();
    expect(row.description).toContain("runs on your computer");
    expect(row.explain?.heading).toBe("Runs on your computer");
    expect(row.explain?.body).toContain("expired");
  });

  it("says the build has expired when no computer can run it", () => {
    const row = card({ ...expired, availableViaAgent: false });
    expect(row.state).toBe("degraded");
    expect(row.description).toContain("expired");
    expect(row.explain?.heading).toBe("This FoldX build has expired");
    expect(row.explain?.body).toContain("2026-12-31");
  });
});
