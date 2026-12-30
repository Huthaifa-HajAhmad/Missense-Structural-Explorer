/**
 * AccountGate — decides, before the app mounts, whether the reader sees the app or an account screen.
 *
 *   loading            → a quiet splash (only after a beat, so a fast answer never flashes)
 *   invite/reset link  → that screen, full page
 *   /setup             → first-admin setup, full page
 *   accounts mode, signed out, app never shown → sign-in, full page
 *   otherwise          → the app, with the sign-in dialog over it when asked for
 *
 * Once the app has been on screen it is never unmounted for a lapsed session: that would throw away
 * the reader's work. A session that ends mid-use in `accounts` mode gets a sign-in dialog that cannot
 * be dismissed, over the app it protects.
 */
import React, { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { useAccount } from "../../context/AccountContext";
import { useSettings } from "../../context/SettingsContext";
import { BrandMark } from "../ui/BrandMark";
import { AccountCard } from "./AccountCard";
import { InviteScreen, ResetScreen, SetupScreen, SignInScreen } from "./AccountScreens";
import { FormAlert } from "./fields";

function Splash() {
  const { isDark } = useSettings();
  return (
    <div className={`acct-page acct-splash${isDark ? " dark" : ""}`} role="status" aria-label="Loading the workspace">
      <span className="acct-mark acct-splash-mark" aria-hidden>
        <BrandMark size={40} />
      </span>
    </div>
  );
}

function SessionRecoveryDialog({
  onRetry,
  onSignIn,
}: {
  onRetry: () => Promise<boolean>;
  onSignIn: () => void;
}) {
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState<string | null>(null);

  const handleRetry = async (e: React.FormEvent) => {
    e.preventDefault();
    if (retrying) return;
    setRetrying(true);
    setRetryError(null);
    try {
      const recovered = await onRetry();
      if (!recovered) {
        setRetryError("Could not reach the authentication service. Try again or sign in directly.");
      }
    } finally {
      setRetrying(false);
    }
  };

  return (
    <AccountCard
      variant="dialog"
      title="Could not verify your session"
      lede="A request was refused, and the workspace could not check your sign-in status right now. Retry the session check or sign in directly."
    >
      <form className="acct-form" onSubmit={(e) => void handleRetry(e)} noValidate>
        {retryError && <FormAlert tone="danger">{retryError}</FormAlert>}
        <button
          type="submit"
          className="cs-btn-primary acct-submit"
          disabled={retrying}
          aria-busy={retrying || undefined}
        >
          {retrying ? (
            <>
              <Loader2 className="w-4 h-4 animate-spin" aria-hidden />
              Checking session…
            </>
          ) : (
            "Retry session check"
          )}
        </button>
        <button type="button" className="cs-btn-ghost acct-secondary" onClick={onSignIn} disabled={retrying}>
          Sign in
        </button>
      </form>
    </AccountCard>
  );
}

export function AccountGate({ children }: { children: React.ReactNode }) {
  const account = useAccount();
  const { openSettingsTab } = useSettings();
  // State, not a ref written during render: a render React discards must not count as "shown".
  const [appShown, setAppShown] = useState(false);

  const { flow, gate, status, welcome, clearWelcome } = account;
  const showApp = status !== "loading" && (!gate || (appShown && flow === null));
  useEffect(() => {
    if (showApp && !appShown) setAppShown(true);
  }, [showApp, appShown]);

  // The first admin's next step is inviting the team: take them straight to it, once.
  useEffect(() => {
    if (!showApp || !welcome) return;
    if (welcome === "setup") openSettingsTab("team");
    clearWelcome();
  }, [showApp, welcome, clearWelcome, openSettingsTab]);

  if (status === "loading") return <Splash />;

  if (flow?.kind === "invite") {
    return <InviteScreen token={flow.token} onSignedIn={(u) => account.completeSignIn(u, { welcome: "invite" })} onLeave={account.leaveFlow} />;
  }
  if (flow?.kind === "reset") {
    return <ResetScreen token={flow.token} onSignedIn={(u) => account.completeSignIn(u, { welcome: "reset" })} onLeave={account.leaveFlow} />;
  }
  if (flow?.kind === "setup") {
    return (
      <SetupScreen
        available={Boolean(account.session?.setupAvailable)}
        onSignedIn={(u) => account.completeSignIn(u, { welcome: "setup" })}
        onLeave={account.leaveFlow}
      />
    );
  }

  if (!showApp) {
    const firstTimeSetup = Boolean(account.session?.setupAvailable && !account.session?.accountsExist);
    return (
      <SignInScreen
        variant="page"
        reason={account.signInReason ?? "required"}
        onSignedIn={(u) => account.completeSignIn(u)}
        onOpenSetup={firstTimeSetup ? account.openSetup : undefined}
      />
    );
  }

  // In `accounts` mode a signed-out reader cannot work, so the dialog has no way to dismiss it.
  const mustSignIn = gate;
  const reason = account.signInReason ?? (mustSignIn ? "expired" : null);
  const showRecovery = !reason && account.sessionRecoveryNeeded && status === "unavailable";

  const handleRetrySession = async (): Promise<boolean> => {
    const next = await account.refresh();
    if (next && next.mode !== "legacy" && !next.user) {
      account.openSignIn("required");
    }
    return next !== null;
  };

  return (
    <>
      {children}
      {reason && (
        <SignInScreen
          variant="dialog"
          reason={reason}
          onSignedIn={(u) => account.completeSignIn(u)}
          onClose={mustSignIn ? undefined : account.closeSignIn}
        />
      )}
      {showRecovery && (
        <SessionRecoveryDialog onRetry={handleRetrySession} onSignIn={() => account.openSignIn("required")} />
      )}
    </>
  );
}
