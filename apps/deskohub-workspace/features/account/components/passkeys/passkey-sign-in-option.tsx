"use client";

import { KeyRound, Loader2 } from "lucide-react";
import { useEffect, useRef } from "react";
import { signInWithPasskey } from "@/features/account/passkey-client";
import { type Locale, m } from "@/features/i18n";
import { supportsPasskeyAutofill } from "@/shared/browser/webauthn-capabilities";
import { Button } from "@/shared/components/ui/button";

type PasskeySignInOptionProps = {
  readonly disabled: boolean;
  readonly locale: Locale;
  /** Where to continue after sign-in; validated before use. */
  readonly returnTo?: string;
  readonly ready: boolean;
  readonly pending: boolean;
  /** Pauses autofill while another sign-in attempt is in progress. */
  readonly pauseAutofill: boolean;
  readonly onStart: () => void;
  readonly onSettled: (outcome: "cancelled" | "failed") => void;
};

/**
 * The sign-in card's explicit passkey button. While mounted, the email field
 * above also offers saved passkeys in its autofill.
 */
export function PasskeySignInOption({
  disabled,
  locale,
  returnTo,
  ready,
  pending,
  pauseAutofill,
  onStart,
  onSettled,
}: PasskeySignInOptionProps) {
  // An autofill request waits until the customer picks a passkey. The
  // button's attempt cancels it, and it starts again once that attempt
  // settles. Its failures stay quiet: the customer never asked for it, and
  // hosts that can't run passkey ceremonies reject it.
  useEffect(() => {
    if (!ready || pauseAutofill) return;
    const autofill = new AbortController();
    void supportsPasskeyAutofill().then((supported) => {
      if (!supported) return;
      void signInWithPasskey({
        locale,
        returnTo,
        autoFill: true,
        signal: autofill.signal,
      });
    });
    return () => autofill.abort();
  }, [locale, returnTo, pauseAutofill, ready]);

  // A button attempt continues to the destination it started for. Another
  // destination, or unmounting the option, cancels it.
  const destination = useRef<{
    readonly locale: Locale;
    readonly returnTo?: string;
    readonly signal: AbortSignal;
  }>(undefined);
  useEffect(() => {
    const lifetime = new AbortController();
    destination.current = { locale, returnTo, signal: lifetime.signal };
    return () => lifetime.abort();
  }, [locale, returnTo]);

  const signIn = async () => {
    if (destination.current === undefined) return;
    const attempt = destination.current;
    onStart();
    const result = await signInWithPasskey(attempt);
    if (result === "signed-in" || destination.current !== attempt) return;
    onSettled(result);
  };

  return (
    <Button
      disabled={!ready || disabled}
      fullWidth
      id="account-sign-in-passkey"
      onClick={signIn}
      type="button"
      variant="secondary"
    >
      {pending ? (
        <Loader2 aria-hidden="true" className="size-4 animate-spin" />
      ) : (
        <KeyRound aria-hidden="true" className="size-4" />
      )}
      {pending
        ? m.accountSignInPasskeyPending({}, { locale })
        : m.accountSignInPasskey({}, { locale })}
    </Button>
  );
}
