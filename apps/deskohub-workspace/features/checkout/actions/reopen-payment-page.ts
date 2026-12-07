"use server";

import { Effect } from "effect";
import { updateTag } from "next/cache";
import { liveCheckoutPaymentPage } from "@/features/checkout/backend/checkout/checkout-payment-page.service";
import { paymentProviderSettings } from "@/features/checkout/backend/payment/payment-provider-selection";
import { m } from "@/features/i18n";
import { defineWorkspaceAction } from "@/shared/backend/workspace-action";
import { currentRequestHeaders } from "@/shared/backend/workspace-request-context";
import { checkoutBackend } from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";
import {
  reopenPaymentPageForVisitor,
  reopenPaymentPageSchema,
} from "./reopen-payment-page.server";

const reopenPaymentPageAction = defineWorkspaceAction(
  {
    operation: "checkout.reopen-payment-page",
    fallback: m.checkoutStatusOpenPaymentPageError,
    schema: reopenPaymentPageSchema,
  },
  Effect.fnUntraced(function* (input) {
    const { transport, preview } = yield* checkoutBackend;
    if (transport === "local") {
      return yield* reopenPaymentPageForVisitor(input).pipe(
        Effect.provide(liveCheckoutPaymentPage)
      );
    }
    const caller = RequestCaller.protectedReservation(
      yield* currentRequestHeaders,
      input.locale
    );
    const { mockEnabled } = yield* paymentProviderSettings;
    const { result, invalidated } = yield* withWorkspaceRpcClient(
      caller,
      preview,
      (client) =>
        client.reopenPaymentPage(
          mockEnabled
            ? { orderId: input.orderId, mockPayments: true }
            : { orderId: input.orderId }
        ),
      "protected-reservation",
      "40 seconds"
    );
    for (const tag of invalidated) updateTag(tag);
    return result;
  })
);

export const reopenPaymentPage: typeof reopenPaymentPageAction = async (
  ...args: Parameters<typeof reopenPaymentPageAction>
) => {
  "use server";
  return await reopenPaymentPageAction(...args);
};
