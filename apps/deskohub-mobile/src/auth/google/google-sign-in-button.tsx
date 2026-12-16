import { Effect, Fiber } from "effect";
import { useEffect, useState } from "react";
import { useAppLocale } from "../../i18n/locale-context";
import { m } from "../../i18n/messages";
import { Button } from "../../ui/controls";
import { googleMark } from "../../ui/provider-marks";
import { apiOrigin } from "../auth-client";
import { readGoogleSignInEnabled } from "./google-sign-in";

/**
 * Whether the Workspace offers Google sign-in, read once per mount. It is
 * `false` until the Workspace says yes, so the option never shows for a
 * server that can't take it.
 */
export const useGoogleSignInEnabled = (): boolean => {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    const read = Effect.runFork(
      readGoogleSignInEnabled(
        (input, init) => globalThis.fetch(input, init),
        apiOrigin
      ).pipe(Effect.flatMap((found) => Effect.sync(() => setEnabled(found))))
    );
    return () => {
      Effect.runFork(Fiber.interrupt(read));
    };
  }, []);
  return enabled;
};

/**
 * "Continue with Google": the standard secondary button with Google's mark,
 * under the passkey option. `busy` says the browser is on its way to Google
 * (or, with `busyLabel`, back from it).
 */
export function GoogleSignInButton({
  onPress,
  busy,
  busyLabel,
  disabled,
}: {
  readonly onPress: () => void;
  readonly busy: boolean;
  /** What the busy button says; by default that Google is opening. */
  readonly busyLabel?: string;
  readonly disabled: boolean;
}) {
  const locale = useAppLocale();
  return (
    <Button
      variant="secondary"
      mark={googleMark}
      label={
        busy
          ? (busyLabel ?? m.signin_google_opening({}, { locale }))
          : m.signin_continue_with_google({}, { locale })
      }
      busy={busy}
      disabled={disabled}
      onPress={onPress}
    />
  );
}
