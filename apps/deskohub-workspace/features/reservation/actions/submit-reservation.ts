"use server";

import { Effect, Layer } from "effect";
import { SavedPaymentMethodsReleaseGateRequest } from "@/features/account/server/account-release-gates.server";
import { checkoutSubmitDeadline } from "@/features/checkout/backend/checkout";
import { QrPaymentsReleaseGateRequest } from "@/features/checkout/backend/checkout/public-reservation-payment-account";
import { submitReservationRemotely } from "@/features/checkout/backend/checkout/reservation-payment-transport.server";
import { ReferralReleaseGateRequest } from "@/features/referrals/referral-release-gate.server";
import {
  submitReservationLocally,
  withReservationSubmitVerification,
} from "@/features/reservation/actions/submit-reservation-composition";
import { submitReservationSchema } from "@/features/reservation/actions/submit-reservation-input";
import { VercelQueuePublisher } from "@/shared/backend/queue/vercel-queue-publisher";
import { defineWorkspaceAction } from "@/shared/backend/workspace-action";
import { checkoutBackend } from "@/shared/rpc/workspace-backend-preview.server";

const submitReservationAction = defineWorkspaceAction(
  {
    operation: "checkout.submit-reservation",
    deadline: checkoutSubmitDeadline,
    schema: submitReservationSchema,
    logInput: false,
  },
  (input) =>
    withReservationSubmitVerification(
      input,
      Effect.gen(function* () {
        const { transport, preview } = yield* checkoutBackend;
        return transport === "local"
          ? yield* submitReservationLocally(input).pipe(
              Effect.provide(VercelQueuePublisher)
            )
          : yield* submitReservationRemotely(input, preview);
      })
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          ReferralReleaseGateRequest,
          SavedPaymentMethodsReleaseGateRequest,
          QrPaymentsReleaseGateRequest
        )
      )
    )
);

export const submitReservation: typeof submitReservationAction = async (
  ...args: Parameters<typeof submitReservationAction>
) => {
  "use server";
  return await submitReservationAction(...args);
};
