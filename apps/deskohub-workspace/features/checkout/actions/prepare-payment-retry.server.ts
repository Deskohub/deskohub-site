import "server-only";

import { supportedLocales as locales } from "@deskohub/i18n/locale-registry";
import { toPaymentRetryStart } from "@deskohub/workspace-backend/features/checkout/backend/checkout/checkout-payment-retry.service";
import { Effect, Schema } from "effect";
import { CheckoutPaymentRetryService } from "@/features/checkout/backend/checkout/checkout-payment-retry.service";
import { readReservationAccessCookie } from "@/features/reservation/backend/reservation-access-cookie";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { getRequestCookies } from "@/shared/backend/utils/request-cookies";

const preparePaymentRetryInputSchema = Schema.Struct({
  orderId: workspaceReservationIdSchema,
  /** The status page's locale; the Pay page opens in it. */
  locale: Schema.Literals(locales),
});

export const preparePaymentRetrySchema = Schema.toStandardSchemaV1(
  preparePaymentRetryInputSchema
);

export type PreparePaymentRetryInput =
  typeof preparePaymentRetryInputSchema.Type;

/**
 * Prepares paying the order again for the visitor of its status page, who
 * may see the order through its access cookie.
 */
export const preparePaymentRetryForVisitor = Effect.fn(
  "checkout.preparePaymentRetryForVisitor"
)(function* ({ locale, orderId }: PreparePaymentRetryInput) {
  const cookieStore = yield* getRequestCookies;
  const retries = yield* CheckoutPaymentRetryService;
  const preparation = yield* retries.prepare({
    accessCookie: readReservationAccessCookie(cookieStore, orderId),
    locale,
    orderId,
  });
  return toPaymentRetryStart(preparation);
});
