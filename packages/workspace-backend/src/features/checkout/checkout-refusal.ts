import { isCustomerAccountRefusal } from "@deskohub/workspace-domain/features/account/customer-account";
import { PayStateRejected } from "@deskohub/workspace-rpc";
import { Effect, Predicate } from "effect";
import { answerFailure } from "../../shared/answer-unavailable";
import { isRejectedToken } from "../../shared/sealed-state-error";
import { AdvertisedPriceMismatchError } from "./backend/checkout/advertised-price-mismatch";
import { CheckoutError } from "./backend/checkout/checkout-error";

/**
 * The errors that say the customer can't have what they asked for: a date or
 * table that is taken, a price or offer that changed, a release that is
 * closed or a detail that is missing. None of them follows a failure.
 */
const refusalTags: ReadonlySet<unknown> = new Set([
  "AgentBookingPaymentInProgressError",
  "AgentBookingProfileRequiredError",
  "AvailabilityQueryInvalid",
  "CheckoutAttemptUnavailableError",
  "CheckoutUnavailableError",
  "DiscountAffirmationUnavailableError",
  "EntryPackPurchaseError",
  "EntryPackUnavailableError",
  "OfficePeopleRejectedError",
  "OfficeReservationsDisabledError",
  "OvernightStayUnavailableError",
  "PayStateRejected",
  "PromotionCodeUnavailableError",
  "ReservationIntervalValidationError",
  "TableAssignmentUnavailableError",
  "TeamTableAvailabilityClosed",
  "TeamTableCapacityChanged",
  "TeamTableReservationsDisabledError",
  "UndeliverableContactEmailError",
  "UnlimitedPassHoldsUnavailable",
  "WorkspaceTableUnavailableError",
]);

/**
 * Whether a checkout step was refused rather than failed. A `CheckoutError`
 * or a mismatched price takes the side of the error behind it; one without any
 * is a refusal, although `checkout_failed` then doesn't say why.
 */
export const isCheckoutRefusal = <E>(error: E): boolean =>
  error instanceof CheckoutError ||
  error instanceof AdvertisedPriceMismatchError
    ? error.cause === undefined || isCheckoutRefusal(error.cause)
    : isRejectedToken(error) ||
      isCustomerAccountRefusal(error) ||
      (Predicate.hasProperty(error, "_tag") && refusalTags.has(error._tag));

/**
 * Logs a refusal whose answer doesn't tell the customer, or support, why. The
 * error's stack location tells which check it was.
 */
export const logCheckoutRefusal = <E>(error: E) =>
  Effect.logWarning("Checkout refused", { cause: error });

/** The checkout steps' answer, which says that a step failed but not why. */
export const orPayStateRejected = answerFailure(
  () => new PayStateRejected(),
  isCheckoutRefusal
);
