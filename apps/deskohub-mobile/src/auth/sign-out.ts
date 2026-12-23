import { Effect, Layer } from "effect";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import { AccountExitFence } from "../customer-api/account-scoped-storage";
import { deviceOnboardingDraftLayer } from "../customer-api/device-onboarding-draft-layer";
import { eraseDraftForSignOut } from "../customer-api/exit-cleanup";
import { authClient } from "./auth-client";
import { PendingSignIns } from "./pending-sign-in.service";
import { SignOutFailure, signOutOf } from "./sign-out-request";

export { SignOutFailure } from "./sign-out-request";

/**
 * Signing out ends an unfinished reauthentication. Left stored, it would
 * still guard its account, and use up and refuse the link of another account
 * that the customer signed out to open. A failure doesn't stop the sign-out.
 */
const endReauthentication = Effect.service(PendingSignIns).pipe(
  Effect.flatMap((pendingSignIns) => pendingSignIns.clear),
  Effect.ignore({
    log: "Warn",
    message: "Couldn't end the unfinished reauthentication",
  }),
  Effect.provide(PendingSignIns.fromStore(SecureStore))
);

const withNativeDraftErased = (request: Effect.Effect<void, SignOutFailure>) =>
  Effect.suspend(() =>
    eraseDraftForSignOut(
      authClient.$store.atoms.session?.get().data?.session.id,
      request
    )
  ).pipe(
    Effect.provide(
      Layer.merge(deviceOnboardingDraftLayer, AccountExitFence.Default)
    ),
    Effect.mapError(() => new SignOutFailure())
  );

/**
 * Ends the session under the auth write lock. On native it first ends an
 * unfinished reauthentication and erases the draft.
 */
export const signOut = signOutOf(
  authClient,
  Platform.OS === "web"
    ? undefined
    : (request) =>
        endReauthentication.pipe(
          Effect.andThen(withNativeDraftErased(request))
        )
);
