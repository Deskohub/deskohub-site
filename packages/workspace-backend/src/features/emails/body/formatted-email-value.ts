import * as administration from "@deskohub/i18n/administration/paraglide/messages";
import type { Locale } from "@deskohub/i18n/paraglide/runtime";
import {
  type EmailValueFormat,
  WORKSPACE_SITE_TIME_ZONE,
} from "@deskohub/workspace-admin-api";
import { getAdministrationPaymentAttemptStateLabel } from "@deskohub/workspace-domain/features/administration/payment-presentation";
import {
  type PaymentAttemptState,
  paymentAttemptStates,
} from "@deskohub/workspace-domain/features/checkout/payment-attempt-states";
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
import { Option } from "effect";

type Wording = (locale: Locale) => string;

const statusGroups: Readonly<Record<string, Wording>> = {
  attention: (locale) =>
    administration.administrationFilterReservationStatusNeedsAttention(
      {},
      { locale }
    ),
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

const reservationFamilies: Readonly<Record<string, Wording>> = {
  cowork: (locale) =>
    administration.administrationFilterReservationTypeCowork({}, { locale }),
  "meeting-room": getWorkspaceMeetingRoomProductTitle,
  office: getWorkspaceOfficeProductTitle,
  table: getWorkspaceTableProductTitle,
};

const settlements: Readonly<Record<string, Wording>> = {
  settled: (locale) =>
    administration.administrationWithdrawalSettled({}, { locale }),
  in_progress: (locale) =>
    administration.administrationWithdrawalInProgress({}, { locale }),
  needs_attention: (locale) =>
    administration.administrationWithdrawalNeedsAttention({}, { locale }),
};

const promotionClaimStates: Readonly<Record<string, Wording>> = {
  reserved: (locale) =>
    administration.discountsClaimStateReserved({}, { locale }),
  redeemed: (locale) =>
    administration.discountsClaimStateRedeemed({}, { locale }),
  released: (locale) =>
    administration.discountsClaimStateReleased({}, { locale }),
};

const isPaymentAttemptState = (value: string): value is PaymentAttemptState =>
  paymentAttemptStates.some((state) => state === value);

const worded =
  (wordings: Readonly<Record<string, Wording>>) =>
  (value: string, locale: Locale) =>
    Object.hasOwn(wordings, value)
      ? Option.fromUndefinedOr(wordings[value]?.(locale))
      : Option.none<string>();

const formatters: Readonly<
  Record<
    EmailValueFormat,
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
  "reservation-status-group": worded(statusGroups),
  "withdrawal-settlement": worded(settlements),
  "payment-state": (value, locale) =>
    Option.liftPredicate(value, isPaymentAttemptState).pipe(
      Option.map((state) =>
        getAdministrationPaymentAttemptStateLabel(state, locale)
      )
    ),
  "promotion-claim-state": worded(promotionClaimStates),
};

/** A stored value in the email's language; none when it isn't of its format. */
export const formattedEmailValue = (
  value: string,
  format: EmailValueFormat,
  locale: Locale
) => formatters[format](value, locale);
