import "server-only";

import { PaymentReturnDestination } from "@deskohub/workspace-backend/features/checkout/backend/checkout/payment-return-destination";
import { PaymentSessions } from "@deskohub/workspace-backend/features/checkout/backend/payment/payment-session";
import { Effect, Layer } from "effect";
import { getPaymentReturnDestination } from "@/features/checkout/backend/checkout/payment-return-destination";
import { startPaymentSession } from "@/features/checkout/backend/payment/payment-session";
import { PublishedPaymentDocumentsLive } from "@/features/legal/published-payment-documents.server";
import { SealedStateKeys } from "@/shared/backend/sealed-state-keys.service";
import { CoworkPassesReleaseGate } from "./cowork-passes-release-gate";

/**
 * Pass checkout's payment services on this deployment: its payment
 * callbacks, the app's payment return destinations, and the published
 * documents.
 */
export const PassCheckoutPaymentLive = Layer.mergeAll(
  PublishedPaymentDocumentsLive,
  Layer.succeed(PaymentSessions, { start: startPaymentSession }),
  Layer.succeed(PaymentReturnDestination, {
    passPurchase: ({ target, orderId }) =>
      getPaymentReturnDestination({
        kind: "pass-purchase",
        target,
        orderId,
      }).pipe(Effect.orDie),
  })
);

/**
 * What a website pass checkout runs with: its payment services, the release
 * gate, and the sealed checkout links.
 */
export const PassCheckoutLocalLive = Layer.mergeAll(
  PassCheckoutPaymentLive,
  CoworkPassesReleaseGate.Live,
  SealedStateKeys.Default
);
