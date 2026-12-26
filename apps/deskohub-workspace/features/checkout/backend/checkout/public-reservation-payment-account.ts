import "server-only";

// Registers the Next.js flag sources that the gate's `Live` decides over.
import "@/features/feature-flags/backend/workspace-feature-flag.service";

import {
  makePublicReservationPaymentAccount,
  type PublicReservationPaymentAccount,
} from "@deskohub/workspace-backend/features/checkout/backend/checkout/public-reservation-payment-window";
import {
  QrPaymentsReleaseGate,
  qrPaymentsReleaseRunPolicy,
} from "@deskohub/workspace-backend/features/checkout/backend/checkout/qr-payments-release-gate";
import { FioAccountHealth } from "@deskohub/workspace-backend/features/checkout/backend/fio/fio-account-health.service";
import { Effect, Layer } from "effect";
import { releaseGateForRequest } from "@/features/feature-flags/backend/release-gate.server";
import type { Locale } from "@/features/i18n";
import { checkoutBackend } from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";
import { FioAccounts } from "../fio/fio-accounts.service";
import { paymentProviderSettings } from "../payment/payment-provider-selection";

export { FioAccountHealth, QrPaymentsReleaseGate };

const qrPaymentsRequest = releaseGateForRequest(QrPaymentsReleaseGate, {
  operation: "checkout.qr-payments-enabled",
  ...qrPaymentsReleaseRunPolicy,
});

/** The QR payments gate backed by the request's one decision. */
export const QrPaymentsReleaseGateRequest = qrPaymentsRequest.layer;

/** Request-scoped Fio account and QR release gate services for public checkout reads. */
export const publicReservationPaymentAccountServices = Layer.merge(
  FioAccounts.Default,
  QrPaymentsReleaseGateRequest
);

/** Debounced Fio API health check service for Pay-page QR eligibility. */
export const publicFioAccountHealthServices = FioAccountHealth.Live;

/**
 * Checks whether Fio is healthy enough to offer QR payments for `accountKey`.
 * Routes through the Cloud Run checkout API when remote transport is active so
 * probes test the same GCP egress path as live polling and emit Cloud Logging
 * errors that trigger `FioApiFailureAlert`.
 */
export const checkPublicFioAccountHealth = Effect.fnUntraced(function* (
  accountKey: string,
  locale: Locale
) {
  const { transport, preview } = yield* checkoutBackend;
  if (transport === "local") {
    return yield* Effect.flatMap(FioAccountHealth, (health) =>
      health.isAccountHealthy(accountKey)
    );
  }
  const reply = yield* withWorkspaceRpcClient(
    RequestCaller.public(locale),
    preview,
    (client) => client.checkFioAccountHealth({ accountKey }),
    "protected-reservation"
  );
  return reply.healthy;
});

export const getPublicReservationPaymentAccount: PublicReservationPaymentAccount =
  (accountKey) =>
    Effect.flatMap(paymentProviderSettings, ({ mode }) =>
      makePublicReservationPaymentAccount(() => mode === "mock")(accountKey)
    );
