import { DotyposCustomerIdSchema as dotyposCustomerIdSchema } from "@deskohub/dotypos";
import { isLocale } from "@deskohub/i18n/paraglide/runtime";
import { testEmailAddress } from "@deskohub/test-email";
import {
  AdministrationCustomerDetail,
  requiredEmailLocale,
} from "@deskohub/workspace-admin-api";
import {
  CustomerValueMissing,
  CustomerValueSource,
} from "@deskohub/workspace-backend/features/emails/customer-value-source";
import { getAdministrationReservationProductTitle } from "@deskohub/workspace-domain/features/administration/reservation-product";
import { Effect, Layer, Schema } from "effect";
import { CustomerValues } from "../customer/customer-values.service";

/** A fictional customer, with its product named in the email's language as a real customer's is. */
const syntheticEmailCustomer = (locale: string): AdministrationCustomerDetail =>
  Schema.decodeSync(AdministrationCustomerDetail)({
    profile: {
      customer: {
        id: dotyposCustomerIdSchema.make("sample-customer"),
        displayName: "Sample Customer",
        email: testEmailAddress("sample-customer"),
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

/** Resolves customer values against the fictional customer. */
export const syntheticCustomerValues = CustomerValues.Delivery.pipe(
  Layer.provide(
    Layer.succeed(CustomerValueSource, {
      profile: ({ locale }) =>
        Effect.fromNullishOr(syntheticEmailCustomer(locale).profile).pipe(
          Effect.mapError(
            () => new CustomerValueMissing({ reason: "customer-not-found" })
          )
        ),
      activity: ({ locale }) =>
        Effect.succeed(syntheticEmailCustomer(locale).activity),
    })
  )
);
