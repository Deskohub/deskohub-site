"use client";

import { Loader2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { PasskeySignInOption } from "@/features/account/components/passkeys/passkey-sign-in-option";
import {
  type GoogleSignInFailure,
  signInWithGoogle,
} from "@/features/account/google-sign-in";
import type { SignInPurpose } from "@/features/account/routes";
import { type Locale, m } from "@/features/i18n";
import { Button } from "@/shared/components/ui/button";

type AlternativeSignInFailure =
  | { readonly method: "passkey" }
  | { readonly method: "google"; readonly reason: GoogleSignInFailure };

type SignInAlternativeMethodsProps = {
  readonly emailSubmitCount: number;
  readonly emailSubmitting: boolean;
  readonly googleEnabled: boolean;
  readonly googleCallbackFailure: GoogleSignInFailure | null;
  readonly locale: Locale;
  readonly onClearGoogleCallbackFailure: () => void;
  readonly onPendingChange: (pending: boolean) => void;
  readonly passkeysEnabled: boolean;
  readonly purpose: SignInPurpose | undefined;
  readonly ready: boolean;
  readonly returnTo: string | undefined;
};

const googleSignInFailureMessage = (
  reason: GoogleSignInFailure,
  locale: Locale
): string =>
  ({
    automated: () => m.accountSignInAutomatedRequest({}, { locale }),
    "rate-limited": () => m.accountSignInRateLimited({}, { locale }),
    "email-not-authoritative": () =>
      m.accountSignInGoogleEmailNotAuthoritative({}, { locale }),
    "email-not-verified": () =>
      m.accountSignInGoogleEmailNotVerified({}, { locale }),
    failed: () => m.accountSignInGoogleFailed({}, { locale }),
  })[reason]();

const alternativeFailureMessage = (
  failure: AlternativeSignInFailure | null,
  locale: Locale
): string | null => {
  if (failure === null) return null;
  if (failure.method === "passkey") {
    return m.accountSignInPasskeyFailed({}, { locale });
  }
  return googleSignInFailureMessage(failure.reason, locale);
};

/**
 * The alternative sign-in options below the email form: passkey first when
 * enabled, followed by Google when available, sharing one divider and one
 * mounted status region for failures.
 */
export function SignInAlternativeMethods({
  emailSubmitCount,
  emailSubmitting,
  googleEnabled,
  googleCallbackFailure,
  locale,
  onClearGoogleCallbackFailure,
  onPendingChange,
  passkeysEnabled,
  purpose,
  ready,
  returnTo,
}: SignInAlternativeMethodsProps) {
  const [passkeyPending, setPasskeyPending] = useState(false);
  const [googlePending, setGooglePending] = useState(false);
  const [attemptFailure, setAttemptFailure] =
    useState<AlternativeSignInFailure | null>(null);
  const [clearedSubmitCount, setClearedSubmitCount] =
    useState(emailSubmitCount);
  const destinationKey = `${locale}\0${purpose ?? ""}\0${returnTo ?? ""}`;
  const [trackedDestination, setTrackedDestination] = useState(destinationKey);

  if (clearedSubmitCount !== emailSubmitCount) {
    setClearedSubmitCount(emailSubmitCount);
    setAttemptFailure(null);
  }

  if (trackedDestination !== destinationKey) {
    setTrackedDestination(destinationKey);
    setGooglePending(false);
    setPasskeyPending(false);
  }

  const googleInFlight = useRef(false);
  const googleAttempt = useRef<{
    readonly locale: Locale;
    readonly purpose?: SignInPurpose;
    readonly returnTo?: string;
    readonly signal: AbortSignal;
  }>(undefined);

  // A Google attempt continues to the destination it started for. Changing
  // destination, purpose, or locale, or unmounting the card, aborts it.
  useEffect(() => {
    const lifetime = new AbortController();
    googleAttempt.current = {
      locale,
      purpose,
      returnTo,
      signal: lifetime.signal,
    };
    googleInFlight.current = false;
    return () => {
      googleInFlight.current = false;
      lifetime.abort();
    };
  }, [locale, purpose, returnTo]);

  // Returning from Google via the browser back-forward cache restores the
  // document, so clear the pending state it left with.
  useEffect(() => {
    const resetOnRestore = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      googleInFlight.current = false;
      setGooglePending(false);
    };
    window.addEventListener("pageshow", resetOnRestore);
    return () => window.removeEventListener("pageshow", resetOnRestore);
  }, []);

  const anyPending = passkeyPending || googlePending;
  useEffect(() => {
    onPendingChange(anyPending);
  }, [anyPending, onPendingChange]);

  const startGoogleSignIn = async () => {
    if (
      !ready ||
      emailSubmitting ||
      passkeyPending ||
      googlePending ||
      googleInFlight.current ||
      googleAttempt.current === undefined
    ) {
      return;
    }
    const attempt = googleAttempt.current;
    googleInFlight.current = true;
    onClearGoogleCallbackFailure();
    setAttemptFailure(null);
    setGooglePending(true);
    const result = await signInWithGoogle(attempt);
    if (googleAttempt.current !== attempt) return;
    if (result === "redirecting") return;
    googleInFlight.current = false;
    setGooglePending(false);
    if (result !== "cancelled") {
      setAttemptFailure({ method: "google", reason: result });
    }
  };

  const shownFailure: AlternativeSignInFailure | null =
    attemptFailure ??
    (googleCallbackFailure !== null
      ? { method: "google", reason: googleCallbackFailure }
      : null);

  const failureMessage = alternativeFailureMessage(shownFailure, locale);

  const hasMethods = passkeysEnabled || googleEnabled;
  const controlsDisabled = emailSubmitting || anyPending;

  return (
    <div className={hasMethods ? "mt-2" : undefined}>
      {hasMethods && (
        <>
          <div className="flex items-center gap-3 text-xs font-semibold uppercase tracking-[0.2em] text-navy-blue/45">
            <span aria-hidden="true" className="h-px flex-1 bg-navy-blue/12" />
            {m.accountAuthMethodDivider({}, { locale })}
            <span aria-hidden="true" className="h-px flex-1 bg-navy-blue/12" />
          </div>
          <div className="mt-4 flex flex-col gap-3">
            {passkeysEnabled && (
              <PasskeySignInOption
                disabled={controlsDisabled}
                locale={locale}
                onSettled={(outcome) => {
                  setPasskeyPending(false);
                  if (outcome === "failed") {
                    setAttemptFailure({ method: "passkey" });
                  }
                }}
                onStart={() => {
                  onClearGoogleCallbackFailure();
                  setAttemptFailure(null);
                  setPasskeyPending(true);
                }}
                pauseAutofill={anyPending}
                pending={passkeyPending}
                ready={ready}
                returnTo={returnTo}
              />
            )}
            {googleEnabled && (
              <Button
                disabled={!ready || emailSubmitting || passkeyPending}
                fullWidth
                id="account-sign-in-google"
                onClick={startGoogleSignIn}
                pending={googlePending}
                type="button"
                variant="secondary"
              >
                {googlePending ? (
                  <Loader2 aria-hidden="true" className="size-4 animate-spin" />
                ) : (
                  // biome-ignore lint/performance/noImgElement: Fixed-size provider mark served at its authored resolution.
                  <img
                    alt=""
                    aria-hidden="true"
                    className="size-4 shrink-0 object-contain"
                    height={16}
                    src="/auth/google-g.png"
                    width={16}
                  />
                )}
                {googlePending
                  ? m.accountSignInGooglePending({}, { locale })
                  : m.accountSignInGoogle({}, { locale })}
              </Button>
            )}
          </div>
        </>
      )}
      <div
        aria-live="polite"
        className={
          hasMethods
            ? "mt-3 min-h-5 text-sm text-account-danger"
            : "mt-3 min-h-5 text-sm text-account-danger empty:mt-0 empty:min-h-0"
        }
      >
        {failureMessage}
      </div>
    </div>
  );
}
