import "server-only";

import { Effect, Layer } from "effect";
import { releaseGateForRequest } from "@/features/feature-flags/backend/release-gate.server";
import {
  accountReleaseRunPolicy,
  PasskeyReleaseGate,
  SavedPaymentMethodsReleaseGate,
} from "../backend/account-release-gates";
import { hasInstalledPreviewWithoutSavedCards } from "../preview-saved-cards.server";

// A run that fails beyond the gate's own fail-closed policy, such as a
// runtime that cannot start, rejects.
const passkeyRequest = releaseGateForRequest(PasskeyReleaseGate, {
  operation: "account.passkeys-enabled",
  ...accountReleaseRunPolicy,
});

/**
 * `login_passkeys`, decided once per render: account pages read it to show
 * passkey surfaces. The auth guard decides it in its own run instead.
 */
export const arePasskeysEnabled = passkeyRequest.isOpen;

/** The passkey gate backed by the request's one decision. */
export const PasskeyReleaseGateRequest = passkeyRequest.layer;

const savedPaymentMethods = releaseGateForRequest(
  SavedPaymentMethodsReleaseGate,
  {
    operation: "account.saved-payment-methods-enabled",
    whenRunFails: "close",
    failureCode: "saved_payment_methods_unavailable",
  }
);
// Both Billing and checkout must see the same payment capabilities. Only
// hosts with a card vault can use the visitor's release decision.
export const areSavedPaymentMethodsEnabled = () =>
  hasInstalledPreviewWithoutSavedCards()
    ? Promise.resolve(false)
    : savedPaymentMethods.isOpen();

export const SavedPaymentMethodsReleaseGateRequest = Layer.unwrap(
  Effect.sync(() =>
    hasInstalledPreviewWithoutSavedCards()
      ? SavedPaymentMethodsReleaseGate.fromDecision(false)
      : savedPaymentMethods.layer
  )
);
