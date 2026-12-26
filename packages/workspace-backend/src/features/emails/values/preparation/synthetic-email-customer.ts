import { DotyposCustomerIdSchema as dotyposCustomerIdSchema } from "@deskohub/dotypos";
import { isLocale } from "@deskohub/i18n/paraglide/runtime";
import {
  AdministrationCustomerDetail,
  requiredEmailLocale,
} from "@deskohub/workspace-admin-api";
import { getAdministrationReservationProductTitle } from "@deskohub/workspace-domain/features/administration/reservation-product";
import { Schema } from "effect";

/** The synthetic customer's identifier. No Dotypos customer has it. */
export const syntheticEmailCustomerId =
  dotyposCustomerIdSchema.make("sample-customer");

/**
 * The fictional customer whose data fills previews, test sends, and dry runs
 * that do not name a real customer, with its product named in the email's
 * language as a real customer's is. It contains no personal data.
 */
export const syntheticEmailCustomer = (
  locale: string
): AdministrationCustomerDetail =>
  Schema.decodeSync(AdministrationCustomerDetail)({
    profile: {
      customer: {
        id: syntheticEmailCustomerId,
        displayName: "Sample Customer",
        email: "sample.customer@example.com",
        phone: null,
        discountGroupId: null,
      },
      discountGroups: [],
      codes: [],
      claims: [],
      vouchers: [],
      voucherClaims: [],
    },
    activity: {
      reservations: [],
      reservationHistoryTruncated: false,
      transactions: [],
      transactionHistoryTruncated: false,
      stats: {
        reservationCount: 2,
        favoriteProduct: getAdministrationReservationProductTitle(
          { kind: "cowork", tier: "open-space" },
          isLocale(locale) ? locale : requiredEmailLocale
        ),
        revenue: [],
        discountSavings: [],
      },
      marketingConsent: null,
    },
  });
