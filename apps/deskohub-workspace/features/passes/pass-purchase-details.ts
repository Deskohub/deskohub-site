import { reservationBillingSelectionSchema } from "@deskohub/workspace-domain/features/accounting/reservation-billing-selection.i18n";
import {
  type PassPurchaseBuyer,
  unlimitedGiftRecipientNameMaxLength,
  unlimitedGiftRecipientNameSchema,
} from "@deskohub/workspace-domain/features/passes/pass-purchase-details";
import { Schema } from "effect";
import { updateCustomerProfileSchema } from "@/features/account/contracts";
import { type Locale, m } from "@/features/i18n";
import { reservationCustomerEmailSchema } from "@/features/reservation/reservation-contact";

export const missingUnlimitedGiftRecipientName = (
  input: { readonly holderEmail?: string; readonly recipientName?: string },
  locale: Locale
): Schema.FilterIssue | undefined =>
  input.holderEmail && input.recipientName === undefined
    ? {
        path: ["recipientName"],
        issue: m.unlimitedPassRecipientNameRequired({}, { locale }),
      }
    : undefined;

export const passPurchaseDetailsSchema = (
  locale: Locale,
  product: "entry-pack" | "unlimited"
) =>
  Schema.Struct({
    holderEmail: Schema.optionalKey(reservationCustomerEmailSchema),
    recipientName: Schema.optionalKey(unlimitedGiftRecipientNameSchema(locale)),
    buyerProfile: Schema.optionalKey(updateCustomerProfileSchema(locale)),
    billing: reservationBillingSelectionSchema,
  }).check(
    Schema.makeFilter((input) =>
      product === "unlimited"
        ? missingUnlimitedGiftRecipientName(input, locale)
        : undefined
    )
  );

export {
  type PassPurchaseBuyer,
  unlimitedGiftRecipientNameMaxLength,
  unlimitedGiftRecipientNameSchema,
};
