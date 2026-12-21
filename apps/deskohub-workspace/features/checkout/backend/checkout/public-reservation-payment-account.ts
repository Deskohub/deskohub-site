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
import { Effect, Layer } from "effect";
import { releaseGateForRequest } from "@/features/feature-flags/backend/release-gate.server";
import { FioAccounts } from "../fio/fio-accounts.service";
import { paymentProviderSettings } from "../payment/payment-provider-selection";

export { QrPaymentsReleaseGate };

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

export const getPublicReservationPaymentAccount: PublicReservationPaymentAccount =
  (accountKey) =>
    Effect.flatMap(paymentProviderSettings, ({ mode }) =>
      makePublicReservationPaymentAccount(() => mode === "mock")(accountKey)
    );
