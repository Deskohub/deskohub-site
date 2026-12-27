import { Schema } from "effect";
import { AdministrationPassId } from "./identifiers";
import { AdministrationMoney } from "./money";
import {
  AdministrationWithdrawalRetryOutcome,
  AdministrationWithdrawalSettlement,
  AdministrationWithdrawalStep,
} from "./withdrawals";

/** The products a pass purchase sells. */
export const AdministrationPassProduct = Schema.Literals([
  "entry-pack",
  "unlimited",
]);
export type AdministrationPassProduct = typeof AdministrationPassProduct.Type;

/**
 * A day whose booking a pass withdrawal hasn't ended yet, and why:
 * `not-cancelled`, Dotypos hasn't cancelled it; `moved-to-kept-day`, staff
 * moved it to `bookedOn`, a date the customer keeps; `two-bookings`, Dotypos
 * has more than one booking for it; `booking-not-found`, Workspace asked for
 * a booking and can't find it; `desk-move`, its move to another table hasn't
 * finished.
 */
export const AdministrationPassWithdrawalDay = Schema.Struct({
  date: Schema.String,
  reason: Schema.Literals([
    "not-cancelled",
    "moved-to-kept-day",
    "two-bookings",
    "booking-not-found",
    "desk-move",
  ]),
  /**
   * Where to find the day's booking in Dotypos: the date it has there now, which
   * staff may have changed. Two for two bookings; none when not known.
   */
  bookedOn: Schema.Array(Schema.String),
});
export type AdministrationPassWithdrawalDay =
  typeof AdministrationPassWithdrawalDay.Type;

/** A customer's withdrawal from a pass, and what holds it up. */
export const AdministrationPassWithdrawal = Schema.Struct({
  passId: AdministrationPassId,
  product: AdministrationPassProduct,
  submittedAt: Schema.String,
  refundAmount: AdministrationMoney,
  settlement: AdministrationWithdrawalSettlement,
  steps: Schema.Array(AdministrationWithdrawalStep),
  /** It should have finished by now, so staff need to look at it. */
  isHeldUp: Schema.Boolean,
  /**
   * `pass-change`, an unfinished administrator change to the pass goes first;
   * `dotypos-unavailable`, Dotypos can't be read, so `days` is unknown.
   */
  blocker: Schema.NullOr(
    Schema.Literals(["pass-change", "dotypos-unavailable"])
  ),
  days: Schema.Array(AdministrationPassWithdrawalDay),
  /**
   * Days staff gave to another customer in Dotypos; their bookings stay, on the
   * `bookedOn` date. It is empty when not known.
   */
  givenAwayDays: Schema.Array(
    Schema.Struct({
      date: Schema.String,
      bookedOn: Schema.Array(Schema.String),
    })
  ),
});
export type AdministrationPassWithdrawal =
  typeof AdministrationPassWithdrawal.Type;

/** The oldest held-up pass withdrawals; `total` counts all of them. */
export const AdministrationHeldPassWithdrawals = Schema.Struct({
  total: Schema.Number,
  withdrawals: Schema.Array(AdministrationPassWithdrawal),
});
export type AdministrationHeldPassWithdrawals =
  typeof AdministrationHeldPassWithdrawals.Type;

/**
 * An administrator's change to a pass that should have finished by now.
 * Workspace keeps trying it, and finishes or undoes it by itself.
 */
export const AdministrationHeldPassChange = Schema.Struct({
  passId: AdministrationPassId,
  product: AdministrationPassProduct,
  change: Schema.Literals(["grant", "reassign", "validity", "cancel"]),
  requestedAt: Schema.String,
  /** When Workspace last tried; null when it never did. */
  lastAttemptAt: Schema.NullOr(Schema.String),
  /** The change can't be made any more, so what it did is being taken back. */
  isBeingUndone: Schema.Boolean,
  /** The dates whose Dotypos bookings hold it up; none when not known. */
  days: Schema.Array(Schema.String),
  /**
   * Entry pack bookings cancelled in Dotypos after which nothing shows whether
   * that was before the end of `day`. The change waits until an operator
   * answers while cancelling the reservation.
   */
  undecidedBookings: Schema.Array(
    Schema.Struct({ reservationId: Schema.String, day: Schema.String })
  ),
});
export type AdministrationHeldPassChange =
  typeof AdministrationHeldPassChange.Type;

/**
 * An Unlimited pass that was never paid or was cancelled, whose Dotypos
 * bookings should have been cancelled by now. A day with `two-bookings` waits
 * until staff cancel all but one of them in Dotypos. `bookedOn` is empty while
 * Dotypos can't be read.
 */
export const AdministrationUnreleasedPass = Schema.Struct({
  passId: AdministrationPassId,
  validFrom: Schema.String,
  days: Schema.Array(AdministrationPassWithdrawalDay),
});
export type AdministrationUnreleasedPass =
  typeof AdministrationUnreleasedPass.Type;

/**
 * The oldest held-up pass changes, and the ended passes that still have
 * bookings; each `total` counts all of them.
 */
export const AdministrationHeldPassChanges = Schema.Struct({
  total: Schema.Number,
  changes: Schema.Array(AdministrationHeldPassChange),
  unreleased: Schema.Struct({
    total: Schema.Number,
    passes: Schema.Array(AdministrationUnreleasedPass),
  }),
});
export type AdministrationHeldPassChanges =
  typeof AdministrationHeldPassChanges.Type;

export const AdministrationPassWithdrawalRetryResult = Schema.Struct({
  outcome: AdministrationWithdrawalRetryOutcome,
  withdrawal: AdministrationPassWithdrawal,
});
export type AdministrationPassWithdrawalRetryResult =
  typeof AdministrationPassWithdrawalRetryResult.Type;
