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
import { getClaimReleaseReasonLabel } from "@deskohub/workspace-domain/features/discounts/admin/claim-release-reason";
import { discountLabelFor } from "@deskohub/workspace-domain/features/discounts/discount-label";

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
});

/**
 * The activity with the names the administration API gives in English, such
 * as products and statuses, in the email's language instead.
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
        getAdministrationReservationStatusNoteLabel(
          reservation.statusNoteCode,
          locale
        ),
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
      favoriteProduct:
        favoriteReservationProduct &&
        getAdministrationReservationProductTitle(
          favoriteReservationProduct,
          locale
        ),
    },
  };
};

const claimIn = <Claim extends { readonly releaseReason: string | null }>(
  claim: Claim,
  locale: Locale
): Claim => ({
  ...claim,
  releaseReason:
    claim.releaseReason &&
    getClaimReleaseReasonLabel(claim.releaseReason, locale),
});

/**
 * The profile with each code's discount, and why a claim was released, in the
 * email's language. A release reason is free text, so it can't be worded from
 * a format as a status code is.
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
        voucherClaims: profile.voucherClaims.map((claim) =>
          claimIn(claim, locale)
        ),
      }
    : profile;
