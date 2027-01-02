import type {
  CustomerAccountState,
  CustomerBookingQuote,
  CustomerBookingSelection,
  CustomerCheckoutPeople,
  CustomerLocale,
  CustomerTeamTableQuote,
} from "@deskohub/workspace-customer-api";
import { Cause, Option } from "effect";
import { AsyncResult } from "effect/reactivity";
import {
  type CustomerRequestFailure,
  CustomerViewError,
  isRetryableViewError,
  viewErrorOf,
} from "../../customer-api/customer-view-error";
import type { CheckoutRestartReason } from "../checkout/booking-problem";
import type { BookingRequest } from "../checkout/checkout-flow";
import {
  type BookingQueryFailure,
  type BookingQueryViewError,
  toBookingQueryError,
} from "../data/booking-query-error";
import type { BookingSelection } from "../selection/booking-selection";
import type {
  CoworkDayHours,
  CoworkOvernightStay,
} from "../selection/cowork-selection";

/** One booking catalog read as a selection screen shows it. */
export type BookingRead<A> =
  | { readonly kind: "loading" }
  | { readonly kind: "loaded"; readonly value: A; readonly refreshing: boolean }
  | {
      readonly kind: "failed";
      readonly error: BookingQueryViewError;
      /** The last value read before the failure, when there was one. */
      readonly value: Option.Option<A>;
      readonly retrying: boolean;
    };

/** The view error of a failed booking read; a defect is unexpected. */
export const bookingQueryErrorOf = (
  cause: Cause.Cause<BookingQueryFailure>
): BookingQueryViewError =>
  Option.match(Cause.findErrorOption(cause), {
    onNone: () => CustomerViewError.Unexpected(),
    onSome: toBookingQueryError,
  });

export const bookingReadOf = <A>(
  result: AsyncResult.AsyncResult<A, BookingQueryFailure>
): BookingRead<A> => {
  if (AsyncResult.isInitial(result)) return { kind: "loading" };
  if (AsyncResult.isFailure(result)) {
    return {
      kind: "failed",
      error: bookingQueryErrorOf(result.cause),
      value: AsyncResult.value(result),
      retrying: result.waiting,
    };
  }
  return { kind: "loaded", value: result.value, refreshing: result.waiting };
};

/** The first failed read among a screen's supporting reads, which it shows. */
export const firstFailedRead = (
  reads: ReadonlyArray<BookingRead<unknown>>
): Extract<BookingRead<unknown>, { readonly kind: "failed" }> | undefined =>
  reads.find(
    (
      read
    ): read is Extract<BookingRead<unknown>, { readonly kind: "failed" }> =>
      read.kind === "failed"
  );

/**
 * Whether the quote failed with the sentence the screen already shows for a
 * supporting read, as when one rate limit fails both. The screen then says
 * it once, and that notice's retry reads the quote again too.
 */
export const quoteFailureRepeats = (
  quote: Option.Option<BookingRead<unknown>>,
  reads: ReadonlyArray<BookingRead<unknown>>,
  sentence: (error: BookingQueryViewError) => string
): boolean => {
  const shown = firstFailedRead(reads);
  return (
    shown !== undefined &&
    Option.exists(
      quote,
      (read) =>
        read.kind === "failed" && sentence(read.error) === sentence(shown.error)
    )
  );
};

/** Whether trying the read again can help; a catalog refusal can't. */
export const isRetryableBookingQueryError = (error: BookingQueryViewError) =>
  !(
    error._tag === "SelectionInvalid" ||
    error._tag === "DateOutOfRange" ||
    error._tag === "SlotUnavailable" ||
    error._tag === "OfferingUnavailable"
  ) && isRetryableViewError(error);

/** The read's value once it has one, also while it reloads. */
export const readValue = <A>(read: BookingRead<A>): Option.Option<A> => {
  if (read.kind === "loaded") return Option.some(read.value);
  return read.kind === "failed" ? read.value : Option.none();
};

/**
 * The selection to quote: a complete one whose only blocker, if any, is
 * availability still loading. A selection already known to be unavailable
 * spends no quote read.
 */
export const quotableSelection = (
  selection: Option.Option<CustomerBookingSelection>,
  blockers: ReadonlyArray<{ readonly _tag: string }>
): Option.Option<CustomerBookingSelection> =>
  Option.filter(selection, () =>
    blockers.every((blocker) => blocker._tag === "AvailabilityPending")
  );

/**
 * Whether Continue can stay enabled while availability finishes loading in the
 * background: the selection is complete, its quote is fresh, no supporting
 * availability read failed, and every blocker is `AvailabilityPending`.
 */
export const isPendingAvailabilityContinuation = ({
  selection,
  blockers,
  quote,
  supportingReads,
}: {
  readonly selection: Option.Option<BookingSelection>;
  readonly blockers: ReadonlyArray<{ readonly _tag: string }>;
  readonly quote: Option.Option<CustomerBookingQuote | CustomerTeamTableQuote>;
  readonly supportingReads: ReadonlyArray<BookingRead<unknown>>;
}): boolean =>
  Option.isSome(selection) &&
  Option.exists(quote, ({ family }) => family === selection.value.family) &&
  blockers.length > 0 &&
  blockers.every((blocker) => blocker._tag === "AvailabilityPending") &&
  firstFailedRead(supportingReads) === undefined;

/**
 * What Continue hands the checkout: only a complete, available selection
 * with its quote, whose token checkout starts from.
 */
export const checkoutRequestOf = <Selection extends BookingSelection>({
  locale,
  selection,
  blockers,
  quote,
  earlySetup,
  dayHours,
  overnightStay,
  people,
}: {
  readonly locale: CustomerLocale;
  readonly selection: Option.Option<Selection>;
  readonly blockers: ReadonlyArray<unknown>;
  readonly quote: Option.Option<CustomerBookingQuote | CustomerTeamTableQuote>;
  /** Meeting room only. */
  readonly earlySetup?: boolean;
  /** Cowork only: structured day-stay hours from the catalog. */
  readonly dayHours?: CoworkDayHours;
  /** Overnight cowork only: the stay's times from the catalog. */
  readonly overnightStay?: CoworkOvernightStay;
  /** Office and Team Table: who is coming. */
  readonly people?: CustomerCheckoutPeople;
}): Option.Option<BookingRequest & { readonly selection: Selection }> =>
  blockers.length > 0
    ? Option.none()
    : Option.flatMap(selection, (current) =>
        Option.map(
          Option.filter(quote, ({ family }) => family === current.family),
          ({
            advertisedPriceToken,
            summary,
            regularPrice,
            websiteSelectionPath,
          }) => ({
            _tag: "Booking" as const,
            locale,
            selection: current,
            advertisedPriceToken,
            quote: {
              summary,
              regularPrice,
              websiteSelectionPath,
            },
            ...(earlySetup === undefined ? {} : { earlySetup }),
            ...(dayHours === undefined ? {} : { dayHours }),
            ...(overnightStay === undefined ? {} : { overnightStay }),
            ...(people === undefined ? {} : { people }),
          })
        )
      );

const restartReasons: Record<CheckoutRestartReason, true> = {
  hold_expired: true,
  availability_changed: true,
  earlier_booking_released: true,
  entry_pack_unavailable: true,
  entry_pack_unavailable_released: true,
  checkout_conflict: true,
  checkout_conflict_released: true,
  quote_expired: true,
  quote_expired_released: true,
  offer_replaced: true,
  reservation_ended: true,
  selection_invalid: true,
  date_out_of_range: true,
  offering_unavailable: true,
  checkout_not_found: true,
};

/** The `restart` search parameter a family screen opens with, if valid. */
const isRestartReason = (value: string): value is CheckoutRestartReason =>
  Object.hasOwn(restartReasons, value);

export const restartReasonOf = (
  param: string | ReadonlyArray<string> | undefined
): Option.Option<CheckoutRestartReason> =>
  typeof param === "string" && isRestartReason(param)
    ? Option.some(param)
    : Option.none();

/** The read's value only while it is current: loaded, also when reloading. */
export const loadedValue = <A>(read: BookingRead<A>): Option.Option<A> =>
  read.kind === "loaded" ? Option.some(read.value) : Option.none();

/**
 * The read's value only once it is loaded and not being read again, so a
 * quote refreshed after a restart (or by its timer) is never continued
 * with the token it replaces.
 */
export const freshValue = <A>(read: BookingRead<A>): Option.Option<A> =>
  read.kind === "loaded" && !read.refreshing
    ? Option.some(read.value)
    : Option.none();

/**
 * Whether the booking screens open without the account: its first read was
 * refused because the account spent its account read budget. Browsing the
 * catalog spends a budget of its own and the checkout still refuses an
 * account that can't book, so that budget alone doesn't close booking.
 */
export const opensWithoutAccount = <E extends CustomerRequestFailure>(
  account: AsyncResult.AsyncResult<CustomerAccountState, E>
): boolean =>
  AsyncResult.isFailure(account) &&
  Option.isNone(AsyncResult.value(account)) &&
  viewErrorOf(account.cause)._tag === "RateLimited";
