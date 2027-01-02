import { describe, expect, it } from "vitest";
import { foldxCard, p2rankCard } from "./computeCards";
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

describe("p2rankCard when P2Rank is installed but cannot be used", () => {
  const row = (p2rankJavaVersion: string | null) =>
    p2rankCard({
      diagnostics: { p2rankReady: false, p2rankStatus: "unavailable", p2rankJavaVersion } as DiagnosticsData,
      capabilities: null,
      isLoaded: true,
      isChecking: false,
      noReadout: false,
    } as ServiceCardContext);

  it("does not blame Java when Java is new enough and the self-test failed", () => {
    const card = row("17.0");
    expect(card.state).toBe("degraded");
    expect(card.description).toContain("failed its self-test");
    expect(card.explain?.heading).toBe("Installed, but cannot run");
    expect(card.explain?.body).not.toContain("missing or too old");
  });

  it.each([null, "1.8", "11.0"])("still asks for Java when the version found is %s", (version) => {
    const card = row(version);
    expect(card.description).toContain("Java 17+ missing");
    expect(card.explain?.heading).toBe("Installed, but needs Java");
  });
});
