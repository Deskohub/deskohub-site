import type { AcceptedPaymentDocuments } from "@deskohub/workspace-backend/features/checkout/backend/checkout/payment-submit-documents";
import { submitReservation } from "@deskohub/workspace-backend/features/checkout/backend/checkout/submit-reservation";
import { PaymentProviderError } from "@deskohub/workspace-backend/features/checkout/backend/payment/payment-provider";
import { Effect, Match } from "effect";
import type { CheckoutError } from "@/features/checkout/backend/checkout/checkout-error";
import { getPublicReservationPaymentAccount } from "@/features/checkout/backend/checkout/public-reservation-payment-account";
import { getReservationStatusPath } from "@/features/checkout/backend/checkout/reservation-status-url";
import { m } from "@/features/i18n";
import type { SubmitReservationInput } from "@/features/reservation/actions/submit-reservation-input";
import { WorkspaceTableUnavailableError } from "@/features/reservation/backend/workspace-availability.service";
import { getReservationAvailabilityUnavailableMessage } from "@/features/reservation/reservation.i18n";
import { PublicSafeActionError } from "@/shared/utils/safe-action-client";

export const submitWorkspaceReservation = (
  input: SubmitReservationInput,
  documents: AcceptedPaymentDocuments
) =>
  submitReservation(
    { ...input, documents },
    getPublicReservationPaymentAccount,
    getReservationStatusPath
  ).pipe(
    Effect.map((checkout) => ({
      message: "Checkout started successfully",
      ...checkout,
    })),

    Effect.mapError((error) => checkoutSubmissionError(input.locale, error))
  );

export const checkoutSubmissionError = (
  locale: SubmitReservationInput["locale"],
  error: CheckoutError,
  /** The payment page couldn't be opened; paying again asks for it anew. */
  paymentPageUnavailable = error.cause instanceof PaymentProviderError &&
    error.cause.pageCanBeAskedForAgain
) =>
  new PublicSafeActionError({
    message: Match.value(error.code).pipe(
      Match.when("meeting_room_reservation_ended", () =>
        m.reservationValidationMeetingRoomEnded({}, { locale })
      ),
      Match.when("office_reservation_ended", () =>
        m.reservationValidationOfficeEnded({}, { locale })
      ),
      Match.when("table_reservation_ended", () =>
        m.reservationValidationTableEnded({}, { locale })
      ),
      Match.when("cowork_reservation_ended", () =>
        m.reservationValidationCoworkEnded({}, { locale })
      ),
      Match.when("cowork_offer_replaced", () =>
        m.reservationValidationCoworkOfferReplaced({}, { locale })
      ),
      Match.when("entry_pack_unavailable", () =>
        m.coworkEntryPackUnavailableDescription({}, { locale })
      ),
      Match.when("checkout_failed", () =>
        Match.value(error.cause).pipe(
          Match.when(
            Match.instanceOf(WorkspaceTableUnavailableError),
            (unavailable) =>
              getReservationAvailabilityUnavailableMessage({
                date: unavailable.date,
                locale,
                reservation: unavailable.reservation,
              })
          ),
          Match.orElse(() =>
            paymentPageUnavailable
              ? m.checkoutStatusOpenPaymentPageError({}, { locale })
              : m.reservationErrorMessage({}, { locale })
          )
        )
      ),
      // Other callers tell missing consents apart; the site
      // keeps showing its generic checkout failure.
      Match.whenOr(
        "legal_consent_required",
        "early_performance_consent_required",
        () => m.reservationErrorMessage({}, { locale })
      ),
      Match.exhaustive
    ),
    cause: error,
  });
