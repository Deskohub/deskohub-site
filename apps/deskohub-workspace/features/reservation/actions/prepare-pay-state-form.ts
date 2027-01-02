import type { ExistingBooking } from "@deskohub/workspace-domain/features/checkout/existing-booking";
import {
  earlierBookingReleaseOf,
  isSelectionTaken,
} from "@deskohub/workspace-domain/features/reservation/earlier-booking-release";
import { Effect, type Layer, Match } from "effect";
import type { CustomerAccountId } from "@/features/account/customer-account";
import { getReservationStatusPath } from "@/features/checkout/backend/checkout/reservation-status-url";
import { type Locale, m } from "@/features/i18n";
import type {
  prepareWorkspacePayState,
  ReservationBooking,
} from "@/features/reservation/backend/reservation-booking.service";
import { BotProtectionService } from "@/shared/backend/bot-protection/bot-protection.service";
import { customerAgentNames } from "@/shared/bot-protection/customer-agents";
import { PublicSafeActionError } from "@/shared/utils/safe-action-client";
import type { PreparePayStateInput } from "./prepare-pay-state.schema";

// The reservation form's side of Pay preparation, around the shared booking
// operation the customer MCP server calls too.

/**
 * The reservation form verifies BotID before the shared booking operation
 * creates any state; the MCP server authenticates agents with OAuth instead.
 */
export const verifyReservationFormHuman = (locale: Locale) =>
  BotProtectionService.pipe(
    // Reservation form: the customer's own purchase path, so verified customer
    // agents may continue; sign-in and payment still gate the order.
    Effect.flatMap((botProtection) =>
      botProtection.verifyHuman({
        verificationFailurePolicy: "allow",
        verifiedBots: { allow: customerAgentNames },
        callSite: "reservation.prepare-pay-state",
      })
    ),
    Effect.mapError(
      (error) =>
        new PublicSafeActionError({
          message: Match.value(error).pipe(
            Match.tagsExhaustive({
              BotDetectedError: () =>
                m.automatedRequestRejected({}, { locale }),
              BotVerificationError: () =>
                m.reservationErrorMessage({}, { locale }),
            })
          ),
          cause: error,
        })
    )
  );

/** Why nothing was booked, and whether the earlier booking is gone as well. */
export const reservationFailureMessage = <Failure>({
  reason,
  taken,
  failure,
  locale,
}: {
  readonly reason: string;
  /** The selection is taken, so sending it again can't book it. */
  readonly taken: boolean;
  readonly failure: Failure;
  readonly locale: Locale;
}) => {
  if (!earlierBookingReleaseOf(failure).earlierBookingReleased) return reason;
  return taken
    ? m.reservationEditUnavailableReleased({}, { locale })
    : m.reservationFailedReleased({ reason }, { locale });
};

/**
 * The booking the customer already has, whose page also continues its
 * payment. With `payment`, they can say that they want another one.
 */
export const toExistingBooking = (
  {
    accountId,
    orderId,
    payment,
    noOtherPlace,
  }: Pick<ExistingBooking, "orderId" | "noOtherPlace"> &
    Partial<Pick<ExistingBooking, "payment">> & {
      readonly accountId?: CustomerAccountId;
    },
  locale: Locale
) => ({
  status: "existing_booking" as const,
  ...(accountId && { accountId }),
  redirectUrl: getReservationStatusPath({ locale, orderId }),
  ...(payment && { orderId, payment, ...(noOtherPlace && { noOtherPlace }) }),
});

type ReservationFormFailure =
  | Layer.Error<typeof ReservationBooking.Live>
  | Effect.Error<ReturnType<typeof prepareWorkspacePayState>>;

/** The public message for a failure while starting or preparing a booking. */
export const toReservationFormError =
  (input: Pick<PreparePayStateInput, "locale">) =>
  (error: ReservationFormFailure) =>
    new PublicSafeActionError({
      message: reservationFailureMessage({
        taken: isSelectionTaken(error),
        failure: error,
        locale: input.locale,
        reason: Match.value(error).pipe(
          Match.tag("UndeliverableContactEmailError", () =>
            m.contactValidationEmailUndeliverable({}, { locale: input.locale })
          ),
          Match.tag("CustomerAccountAccessError", (cause) => {
            if (
              cause.reason === "link-required" &&
              cause.linkReason === "deletion-requested"
            ) {
              return m.accountDeletionPendingError(
                {},
                { locale: input.locale }
              );
            }
            if (cause.reason === "unauthenticated") {
              return m.accountSessionExpired({}, { locale: input.locale });
            }
            return m.reservationErrorMessage({}, { locale: input.locale });
          }),
          Match.orElse(() =>
            m.reservationErrorMessage({}, { locale: input.locale })
          )
        ),
      }),
      cause: error,
    });
