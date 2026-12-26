import * as administration from "@deskohub/i18n/administration/paraglide/messages";
import * as customer from "@deskohub/i18n/paraglide/messages";
import type { Locale } from "@deskohub/i18n/paraglide/runtime";
import {
  type AdministrationDiscountCodeClaim,
  AdministrationPaymentAttempt,
  type AdministrationReservationSummary,
  type AdministrationVoucherClaim,
  type EmailValueFormat,
  WORKSPACE_SITE_TIME_ZONE,
} from "@deskohub/workspace-admin-api";
import { getAdministrationPaymentAttemptStateLabel } from "@deskohub/workspace-domain/features/administration/payment-presentation";
import { formatDiscountAdjustment } from "@deskohub/workspace-domain/features/checkout/format-discount-adjustment";
import {
  getWorkspaceMeetingRoomProductTitle,
  getWorkspaceOfficeProductTitle,
  getWorkspaceTableProductTitle,
} from "@deskohub/workspace-domain/features/checkout/product-catalog.i18n";
import {
  formatInstantDateTime,
  formatPlainDate,
  withPlainSpaces,
} from "@deskohub/workspace-domain/shared/utils/date-time-format";
import { Option, Predicate, Schema } from "effect";

type Wording = (locale: Locale) => string;

/** A wording for every code the API can return, so a new one must get its own. */
type Wordings<Code extends string> = Readonly<Record<Code, Wording>>;

const statusGroups: Wordings<
  AdministrationReservationSummary["status"]["group"]
> = {
  // Staff see that they must act; the customer, that we are on it.
  attention: (locale) => customer.emailReservationBeingChecked({}, { locale }),
  in_progress: (locale) =>
    administration.administrationFilterReservationStatusInProgress(
      {},
      { locale }
    ),
  complete: (locale) =>
    administration.administrationFilterReservationStatusComplete(
      {},
      { locale }
    ),
  cancelled: (locale) =>
    administration.administrationFilterReservationStatusCancelled(
      {},
      { locale }
    ),
};

const reservationFamilies: Wordings<AdministrationReservationSummary["type"]> =
  {
    cowork: (locale) =>
      administration.administrationFilterReservationTypeCowork({}, { locale }),
    "meeting-room": getWorkspaceMeetingRoomProductTitle,
    office: getWorkspaceOfficeProductTitle,
    table: getWorkspaceTableProductTitle,
  };

const reservationPurposes: Wordings<
  NonNullable<AdministrationReservationSummary["purpose"]>
> = {
  personal: (locale) =>
    customer.reservationPurposePersonalLabel({}, { locale }),
  business: (locale) =>
    customer.reservationPurposeBusinessLabel({}, { locale }),
};

const settlements: Wordings<
  NonNullable<AdministrationReservationSummary["withdrawal"]>["settlement"]
> = {
  settled: (locale) =>
    administration.administrationWithdrawalSettled({}, { locale }),
  in_progress: (locale) =>
    administration.administrationWithdrawalInProgress({}, { locale }),
  needs_attention: (locale) =>
    administration.administrationWithdrawalInProgress({}, { locale }),
};

const refundStates: Wordings<AdministrationPaymentAttempt["refundState"]> = {
  not_required: (locale) =>
    administration.administrationPaymentNoRefundRecorded({}, { locale }),
  required: (locale) => customer.emailRefundPending({}, { locale }),
  refunded: (locale) =>
    administration.administrationPaymentStatusRefunded({}, { locale }),
};

const promotionClaimStates: Wordings<
  (AdministrationDiscountCodeClaim | AdministrationVoucherClaim)["state"]
> = {
  reserved: (locale) =>
    administration.discountsClaimStateReserved({}, { locale }),
  redeemed: (locale) =>
    administration.discountsClaimStateRedeemed({}, { locale }),
  released: (locale) =>
    administration.discountsClaimStateReleased({}, { locale }),
};

const isPaymentAttemptState = Schema.is(
  AdministrationPaymentAttempt.fields.state
);

const worded =
  (wordings: Readonly<Record<string, Wording>>) =>
  (value: string, locale: Locale) =>
    Object.hasOwn(wordings, value)
      ? Option.fromUndefinedOr(wordings[value]?.(locale))
      : Option.none<string>();

const textFormatters: Readonly<
  Record<
    Exclude<EmailValueFormat, "amount" | "basis-points">,
    (value: string, locale: Locale) => Option.Option<string>
  >
> = {
  // Plain spaces keep the text the same across ICU versions, so a retried
  // email matches the one first requested.
  instant: Option.liftThrowable((value, locale) =>
    withPlainSpaces(
      formatInstantDateTime({
        instant: Temporal.Instant.from(value),
        locale,
        timeZone: WORKSPACE_SITE_TIME_ZONE,
      })
    )
  ),
  date: Option.liftThrowable((value, locale) =>
    formatPlainDate({ date: Temporal.PlainDate.from(value), locale })
  ),
  "reservation-family": worded(reservationFamilies),
  "reservation-purpose": worded(reservationPurposes),
  "reservation-status-group": worded(statusGroups),
  "withdrawal-settlement": worded(settlements),
  "payment-state": (value, locale) =>
    Option.liftPredicate(value, isPaymentAttemptState).pipe(
      Option.map((state) =>
        getAdministrationPaymentAttemptStateLabel(state, locale)
      )
    ),
  "refund-state": worded(refundStates),
  "promotion-claim-state": worded(promotionClaimStates),
};

/** Currency units, with the minor digits only when there are some, as in prices. */
const formatAmount = (amount: number, locale: Locale) =>
  new Intl.NumberFormat(locale, {
    minimumFractionDigits: Number.isInteger(amount) ? 0 : 2,
  }).format(amount);

/** Hundredths of a percent as a percentage, such as 10% for 1000. */
const formatBasisPoints = (basisPoints: number, locale: Locale) =>
  formatDiscountAdjustment({ kind: "percentage", basisPoints }, locale);

const numberFormatters = {
  amount: formatAmount,
  "basis-points": formatBasisPoints,
};

/** A stored value in the email's language; none when it isn't of its format. */
export const formattedEmailValue = (
  value: string | number,
  format: EmailValueFormat,
  locale: Locale
): Option.Option<string> => {
  if (format === "amount" || format === "basis-points")
    return Option.liftPredicate(value, Predicate.isNumber).pipe(
      Option.map((number) => numberFormatters[format](number, locale))
    );
  return Predicate.isString(value)
    ? textFormatters[format](value, locale)
    : Option.none();
};
