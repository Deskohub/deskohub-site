"use server";

import { Effect, Layer } from "effect";
import { CheckoutService } from "@/features/checkout/backend/checkout/checkout.service";
import { checkoutSubmitDeadline } from "@/features/checkout/backend/checkout/checkout-submit-deadline";
import { QrPaymentsReleaseGateRequest } from "@/features/checkout/backend/checkout/public-reservation-payment-account";
import { publicReservationPaymentStatusServices } from "@/features/checkout/backend/checkout/public-reservation-payment-status.server";
import { continueReservationPaymentRemotely } from "@/features/checkout/backend/checkout/reservation-payment-transport.server";
import { m } from "@/features/i18n";
import { ReferralReleaseGateRequest } from "@/features/referrals/referral-release-gate.server";
import { VercelQueuePublisher } from "@/shared/backend/queue/vercel-queue-publisher";
import { defineWorkspaceAction } from "@/shared/backend/workspace-action";
import { checkoutBackend } from "@/shared/rpc/workspace-backend-preview.server";
import {
  continueReservationPaymentForAuthor,
  continueReservationPaymentSchema,
} from "./continue-reservation-payment.server";

const continueReservationPaymentServices = Layer.merge(
  CheckoutService.Live,
  publicReservationPaymentStatusServices
).pipe(Layer.provide(VercelQueuePublisher));

const continueReservationPaymentAction = defineWorkspaceAction(
  {
    operation: "checkout.continue-reservation-payment",
    deadline: checkoutSubmitDeadline,
    fallback: m.checkoutPaySubmitError,
    schema: continueReservationPaymentSchema,
  },
  Effect.fnUntraced(
    function* (input) {
      const { transport, preview } = yield* checkoutBackend;
      return transport === "local"
        ? yield* continueReservationPaymentForAuthor(input).pipe(
            Effect.provide(continueReservationPaymentServices)
          )
        : yield* continueReservationPaymentRemotely(input, preview);
    },
    Effect.provide(
      Layer.merge(ReferralReleaseGateRequest, QrPaymentsReleaseGateRequest)
    )
  )
);

export const continueReservationPayment: typeof continueReservationPaymentAction =
  async (...args) => {
    "use server";
    return await continueReservationPaymentAction(...args);
  };
