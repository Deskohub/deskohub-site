import { Schema } from "effect";
import { HttpApiEndpoint, OpenApi } from "effect/http-api";
import { CustomerAccountLinkRequired, Money } from "./customer-account-api";
import { CustomerPlainDate } from "./customer-booking-selection";
import { CustomerLocale } from "./customer-locale";
import {
  CustomerPassesUnavailable,
  CustomerPassId,
} from "./customer-pass-reads-api";
import { CustomerServiceUnavailable } from "./customer-session";

const readErrors = [
  CustomerPassesUnavailable.schema,
  CustomerAccountLinkRequired.schema,
  CustomerServiceUnavailable.schema,
] as const;

export const CustomerUnlimitedAutoRenewal = Schema.Struct({
  orderId: CustomerPassId,
  status: Schema.Literals(["pending", "cancelled"]),
  reason: Schema.optionalKey(Schema.Literals(["customer", "replaced"])),
  /** Why renewal stopped without the customer's doing. */
  failure: Schema.optionalKey(
    Schema.Literals(["payment-failed", "not-renewed"])
  ),
  nextRenewalOn: Schema.optionalKey(CustomerPlainDate),
  amount: Schema.optionalKey(Money),
  canChangeCard: Schema.optionalKey(Schema.Boolean),
  /**
   * The renewal date has come and the next pass isn't active yet. After a stop,
   * the charge had begun before it and can still buy that pass.
   */
  inProgress: Schema.optionalKey(Schema.Boolean),
  /** The accepted localized terms route, including the renewal section. */
  termsPath: Schema.String,
}).annotate({ identifier: "CustomerUnlimitedAutoRenewal" });
export type CustomerUnlimitedAutoRenewal =
  typeof CustomerUnlimitedAutoRenewal.Type;

export const CustomerUnlimitedAutoRenewals = Schema.Struct({
  enrollmentAvailable: Schema.Boolean,
  renewalEveryDays: Schema.Int.check(Schema.isGreaterThan(0)),
  /** Current localized terms shown when enrollment is available. */
  enrollmentTermsPath: Schema.optionalKey(Schema.String),
  renewals: Schema.Array(CustomerUnlimitedAutoRenewal),
}).annotate({ identifier: "CustomerUnlimitedAutoRenewals" });
export type CustomerUnlimitedAutoRenewals =
  typeof CustomerUnlimitedAutoRenewals.Type;

export const customerPassRenewalEndpoints = [
  HttpApiEndpoint.get("getUnlimitedAutoRenewals", "/auto-renewals", {
    query: { locale: CustomerLocale },
    success: CustomerUnlimitedAutoRenewals,
    error: readErrors,
  }).annotate(
    OpenApi.Description,
    "Returns the signed-in customer's Unlimited renewal status and whether enrollment is available for the requested locale."
  ),
  HttpApiEndpoint.post(
    "cancelUnlimitedAutoRenewal",
    "/:orderId/auto-renewal/cancel",
    {
      params: { orderId: CustomerPassId },
      success: Schema.Struct({
        status: Schema.Literals(["cancelled", "unavailable"]),
      }),
      error: [
        CustomerPassesUnavailable.schema,
        CustomerAccountLinkRequired.schema,
        CustomerServiceUnavailable.schema,
      ],
    }
  ).annotate(
    OpenApi.Description,
    "Stops future automatic charges for the signed-in customer's Unlimited pass while preserving the paid period. A charge that had already begun may still buy one more period, or is refunded in full."
  ),
] as const;
