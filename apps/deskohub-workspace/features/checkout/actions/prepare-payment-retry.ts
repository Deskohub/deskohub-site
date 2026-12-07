"use server";

import { Effect, Layer } from "effect";
import { updateTag } from "next/cache";
import { CheckoutPaymentRetryService } from "@/features/checkout/backend/checkout/checkout-payment-retry.service";
import { paymentRelease } from "@/features/checkout/backend/checkout/reservation-payment-transport.server";
import { paymentProviderSettings } from "@/features/checkout/backend/payment/payment-provider-selection";
import { m } from "@/features/i18n";
import { ReferralReleaseGateRequest } from "@/features/referrals/referral-release-gate.server";
import { publishCleanupSchedules } from "@/features/reservation/actions/prepare-pay-state-transport.server";
import { VercelQueuePublisher } from "@/shared/backend/queue/vercel-queue-publisher";
import { defineWorkspaceAction } from "@/shared/backend/workspace-action";
import { currentRequestHeaders } from "@/shared/backend/workspace-request-context";
import { checkoutBackend } from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";
import {
  preparePaymentRetryForVisitor,
  preparePaymentRetrySchema,
} from "./prepare-payment-retry.server";

const preparePaymentRetryAction = defineWorkspaceAction(
  {
    operation: "checkout.prepare-payment-retry",
    fallback: m.checkoutPaymentRetryError,
    schema: preparePaymentRetrySchema,
  },
  Effect.fnUntraced(function* (input) {
    const { transport, preview } = yield* checkoutBackend;
    if (transport === "local") {
      return yield* preparePaymentRetryForVisitor(input).pipe(
        Effect.provide(
          CheckoutPaymentRetryService.Live.pipe(
            Layer.provide(VercelQueuePublisher)
          )
        )
      );
    }
    const release = yield* paymentRelease;
    const caller = RequestCaller.protectedReservation(
      yield* currentRequestHeaders,
      input.locale
    );
    const { mockEnabled, mode } = yield* paymentProviderSettings;
    const { result, invalidated } = yield* withWorkspaceRpcClient(
      caller,
      preview,
      (client) =>
        client.preparePaymentRetry({
          orderId: input.orderId,
          release,
          ...(mockEnabled && { mockPayments: true as const }),
          ...(mockEnabled &&
            mode === "fallback" && { connectionFallback: true as const }),
        }),
      "protected-reservation",
      "40 seconds"
    );
    for (const tag of invalidated) updateTag(tag);
    yield* publishCleanupSchedules(result.cleanup);
    return result.retry;
  }, Effect.provide(ReferralReleaseGateRequest))
);

export const preparePaymentRetry: typeof preparePaymentRetryAction = async (
  ...args: Parameters<typeof preparePaymentRetryAction>
) => {
  "use server";
  return await preparePaymentRetryAction(...args);
};
