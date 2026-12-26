import { reservationBillingSelectionSchema } from "@deskohub/workspace-domain/features/accounting/reservation-billing-selection.i18n";
import { passCheckoutHandoffTokenMaxLength } from "@deskohub/workspace-domain/features/passes/pass-checkout";
import { Schema } from "effect";
import { updateCustomerProfileSchema } from "@/features/account/contracts";
import { paymentAttemptIdSchema } from "@/features/checkout/checkout-identifiers";
import type { Locale } from "@/features/i18n";
import { locales } from "@/features/i18n";
import { type OrderId, orderIdSchema } from "@/features/order";
import { reservationCustomerEmailSchema } from "@/features/reservation/reservation-contact";
import {
  type EntryPackProduct,
  entryPackProductSchema,
  passTiers,
} from "./pass-offer";
import { entryPackCheckoutPath } from "./routes";

export {
  type EntryPackCheckoutPrice,
  getEntryPackPayPath,
} from "@deskohub/workspace-domain/features/passes/pass-checkout";

export function readEntryPackSelection(query: {
  readonly tier?: string | string[];
  readonly size?: string | string[];
}): EntryPackProduct {
  return {
    kind: "entry-pack",
    tier: passTiers.find((tier) => tier === query.tier) ?? "reserved-desk",
    size: query.size === "5" ? 5 : 10,
  };
}

export function getEntryPackDetailsPath(
  locale: Locale,
  product: EntryPackProduct,
  orderId?: OrderId,
  /** The order whose discount code the next one takes over. */
  discountCodeOrderId?: OrderId
) {
  const query = new URLSearchParams({
    tier: product.tier,
    size: String(product.size),
    step: "details",
    ...(orderId !== undefined && { order: orderId }),
    ...(discountCodeOrderId !== undefined &&
      discountCodeOrderId !== orderId && { codeOrder: discountCodeOrderId }),
  });
  return `/${locale}${entryPackCheckoutPath}?${query}`;
}

export type { PassPurchaseBuyer as EntryPackBuyer } from "./pass-purchase-details";

const entryPackOrderFields = {
  orderId: orderIdSchema,
  locale: Schema.Literals(locales),
};
const submittedCode = Schema.optionalKey(
  Schema.String.check(Schema.isMaxLength(160))
);
const displayedPriceFingerprint = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{64}$/)
);
export const passCheckoutHandoffTokenSchema = Schema.NonEmptyString.check(
  Schema.isMaxLength(passCheckoutHandoffTokenMaxLength)
);

export const beginEntryPackCheckoutSchema = (locale: Locale) =>
  Schema.Struct({
    ...entryPackOrderFields,
    product: entryPackProductSchema,
    buyerEmail: reservationCustomerEmailSchema,
    holderEmail: Schema.optionalKey(reservationCustomerEmailSchema),
    buyerProfile: Schema.optionalKey(updateCustomerProfileSchema(locale)),
    handoffToken: Schema.optionalKey(passCheckoutHandoffTokenSchema),
    discountCodeOrderId: Schema.optionalKey(orderIdSchema),
  });

export const repriceEntryPackCheckoutSchema = Schema.Struct({
  ...entryPackOrderFields,
  submittedCode,
  displayedPriceFingerprint,
});

export const payEntryPackCheckoutSchema = Schema.Struct({
  ...entryPackOrderFields,
  priorPaymentAttemptId: Schema.optionalKey(paymentAttemptIdSchema),
  accepted: Schema.Boolean,
  acceptedDocuments: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      hash: Schema.String,
    })
  ).check(Schema.isMaxLength(2)),
  displayedPriceFingerprint,
  billing: reservationBillingSelectionSchema,
});
