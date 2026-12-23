import { isLocale, type Locale } from "@deskohub/i18n/paraglide/runtime";
import type {
  AdministrationCustomerActivity,
  AdministrationCustomerTransaction,
} from "@deskohub/workspace-backend/features/administration/administration-customer-reads";
import type { AdminCustomerProfile } from "@deskohub/workspace-backend/features/discounts/admin/discount-administration.service";
import {
  getAdministrationPaymentProviderLabel,
  getAdministrationPaymentStateLabel,
} from "@deskohub/workspace-domain/features/administration/payment-presentation";
import {
  getAdministrationReservationStatusLabel,
  getAdministrationReservationStatusNoteLabel,
} from "@deskohub/workspace-domain/features/administration/reservation-presentation";
import { getAdministrationReservationProductTitle } from "@deskohub/workspace-domain/features/administration/reservation-product";
import type { AdministrationReservationStatusNote } from "@deskohub/workspace-domain/features/administration/reservation-status-labels";
import { getClaimReleaseReasonLabel } from "@deskohub/workspace-domain/features/discounts/admin/claim-release-reason";
import { discountLabelFor } from "@deskohub/workspace-domain/features/discounts/discount-label";
import {
  type Money,
  moneyMajorAmount,
} from "@deskohub/workspace-domain/shared/money/money";

/**
 * The same amount counted in whole currency units, such as 250.5 for 25050 at
 * exponent 2. An email shows an amount's number and currency as separate
 * fields, so the number must read as a price on its own.
 */
const inCurrencyUnits = (money: Money): Money => ({
  value: moneyMajorAmount(money),
  exponent: 0,
  currency: money.currency,
});

type PaymentAttempt = AdministrationCustomerTransaction["attempt"];

const paymentAttemptIn = (
  attempt: PaymentAttempt,
  locale: Locale
): PaymentAttempt => ({
  ...attempt,
  providerLabel: getAdministrationPaymentProviderLabel(
    attempt.provider,
    locale
  ),
  stateLabel: getAdministrationPaymentStateLabel(attempt, locale),
  amount: inCurrencyUnits(attempt.amount),
  refundedAmount:
    attempt.refundedAmount && inCurrencyUnits(attempt.refundedAmount),
});

/**
 * A status note as a customer reads it. Staff are told a booking was cancelled
 * in Dotypos; to the customer it is cancelled.
 */
const statusNoteIn = (
  note: AdministrationReservationStatusNote,
  locale: Locale
) =>
  note === "cancelled_in_dotypos"
    ? getAdministrationReservationStatusLabel("cancelled", locale)
    : getAdministrationReservationStatusNoteLabel(note, locale);

/**
 * The activity with the names the administration API gives in English, such
 * as products and statuses, in the email's language instead, and its amounts
 * in currency units.
 */
export const customerActivityIn = (
  activity: AdministrationCustomerActivity,
  locale: string
): AdministrationCustomerActivity => {
  // The renderer refuses an email in any other language.
  if (!isLocale(locale)) return activity;
  const { favoriteReservationProduct } = activity.stats;
  return {
    ...activity,
    reservations: activity.reservations.map((reservation) => ({
      ...reservation,
      typeLabel: getAdministrationReservationProductTitle(
        reservation.product,
        locale
      ),
      status: {
        ...reservation.status,
        label: getAdministrationReservationStatusLabel(
          reservation.status.code,
          locale
        ),
      },
      statusNote:
        reservation.statusNoteCode &&
        statusNoteIn(reservation.statusNoteCode, locale),
      ...(reservation.withdrawal && {
        withdrawal: {
          ...reservation.withdrawal,
          refundAmount: inCurrencyUnits(reservation.withdrawal.refundAmount),
          refundAmountDue: inCurrencyUnits(
            reservation.withdrawal.refundAmountDue
          ),
        },
      }),
      latestPayment:
        reservation.latestPayment &&
        paymentAttemptIn(reservation.latestPayment, locale),
    })),
    transactions: activity.transactions.map(({ attempt, reservation }) => ({
      attempt: paymentAttemptIn(attempt, locale),
      reservation: {
        ...reservation,
        typeLabel: getAdministrationReservationProductTitle(
          reservation.product,
          locale
        ),
      },
    })),
    stats: {
      ...activity.stats,
      revenue: activity.stats.revenue.map(inCurrencyUnits),
      discountSavings: activity.stats.discountSavings.map(inCurrencyUnits),
      favoriteProduct:
        favoriteReservationProduct &&
        getAdministrationReservationProductTitle(
          favoriteReservationProduct,
          locale
        ),
    },
  };
};

const claimIn = <
  Claim extends {
    readonly appliedAmount: Money;
    readonly releaseReason: string | null;
  },
>(
  claim: Claim,
  locale: Locale
): Claim => ({
  ...claim,
  appliedAmount: inCurrencyUnits(claim.appliedAmount),
  releaseReason:
    claim.releaseReason &&
    getClaimReleaseReasonLabel(claim.releaseReason, locale),
});

/**
 * The profile with each code's discount, and why a claim was released, in the
 * email's language, and its amounts in currency units. A release reason is
 * free text, so it can't be worded from a format as a status code is.
 */
export const customerProfileIn = (
  profile: AdminCustomerProfile,
  locale: string
): AdminCustomerProfile =>
  isLocale(locale)
    ? {
        ...profile,
        codes: profile.codes.map((code) => ({
          ...code,
          discountLabel: discountLabelFor(code.discountLabels, locale),
        })),
        claims: profile.claims.map((claim) => claimIn(claim, locale)),
        vouchers: profile.vouchers.map((voucher) => ({
          ...voucher,
          issuedCredit: inCurrencyUnits(voucher.issuedCredit),
          remainingCredit: inCurrencyUnits(voucher.remainingCredit),
        })),
        voucherClaims: profile.voucherClaims.map((claim) =>
          claimIn(claim, locale)
        ),
      }
    : profile;
