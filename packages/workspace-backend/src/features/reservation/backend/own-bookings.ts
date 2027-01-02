import { DotyposService } from "@deskohub/dotypos";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import type {
  ExistingBooking,
  OwnBookingChoice,
} from "@deskohub/workspace-domain/features/checkout/existing-booking";
import { getWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import { Data, Effect, Option } from "effect";
import {
  getWorkspaceReservationInterval,
  type WorkspaceTableAssignmentReservation,
} from "../../checkout/backend/reservation/workspace-table-assignment.service";
import {
  type BookedInterval,
  decodeBookedReservation,
} from "./booked-reservation";
import { isAwaitingPayment, isPaidBooking } from "./reservation-supersession";
import {
  type WorkspaceReservation,
  WorkspaceReservationRepository,
} from "./workspace-reservation.repository";

/**
 * The customer already has this booking, and its payment is under way or
 * done, so nothing is booked: they continue at that booking, or say that they
 * want another one beside it.
 */
export class CheckoutAttemptBookedError extends Data.TaggedError(
  "CheckoutAttemptBookedError"
)<
  ExistingBooking & {
    /** The signed-in account the request was made as, and the only one told. */
    readonly accountId: CustomerAccountId;
  }
> {}

/** A booking a repeat must not stand beside unless its customer says so. */
const isBeingPaidOrPaid = (reservation: WorkspaceReservation) =>
  isAwaitingPayment(reservation) || isPaidBooking(reservation);

export const toCheckoutAttemptBookedError = (
  reservation: WorkspaceReservation,
  accountId: CustomerAccountId,
  options?: Pick<ExistingBooking, "noOtherPlace">
) =>
  new CheckoutAttemptBookedError({
    accountId,
    orderId: reservation.id,
    payment: isPaidBooking(reservation) ? "paid" : "pending",
    ...options,
  });

/**
 * Whether the customer, asked about `besides`, already agreed to a booking
 * beside this one. IDs grow with time: a booking made after the one they were
 * shown needs a new answer.
 */
const isAcknowledged = (
  reservation: WorkspaceReservation,
  { besides }: OwnBookingChoice
) => besides !== undefined && reservation.id <= besides;

/** Refuses a repeat of the newest booking its customer didn't agree to. */
export const refuseRepeatedBooking = (
  own: readonly WorkspaceReservation[],
  accountId: CustomerAccountId,
  choice: OwnBookingChoice
) => {
  const repeated = own.find(
    (reservation) =>
      isBeingPaidOrPaid(reservation) && !isAcknowledged(reservation, choice)
  );
  return repeated
    ? toCheckoutAttemptBookedError(repeated, accountId)
    : Effect.void;
};

/** The newest own booking that is being paid or paid. */
export const findBooked = (own: readonly WorkspaceReservation[]) =>
  own.find(isBeingPaidOrPaid);

const isSamePlace = (
  requested: WorkspaceTableAssignmentReservation,
  { reservationDetails: booked }: WorkspaceReservation
) =>
  requested.kind !== "cowork" ||
  (booked.kind === "cowork" && booked.entryTier === requested.entryTier);

/**
 * Whether a booked span is the requested time. A coworking visit is its
 * date, so an overnight stay isn't the next day's visit; any other kind is
 * the span itself, since two that overlap share the room.
 */
const isSameTime = (
  requested: WorkspaceTableAssignmentReservation,
  span: BookedInterval,
  booked: BookedInterval
) =>
  requested.kind === "cowork"
    ? getWorkspaceDate(booked.startsAt).toString() === requested.date
    : Temporal.Instant.compare(booked.startsAt, span.endsAt) < 0 &&
      Temporal.Instant.compare(booked.endsAt, span.startsAt) > 0;

/**
 * The customer's own live bookings of the requested kind and place type at
 * the requested time, newest first. Extras, the exact seat and the contact
 * don't make another booking. Only Dotypos knows when a booking is, so the
 * bookings it lists there are matched to the account's own by their IDs; no
 * other customer's booking is ever read. The caller holds the account's lock,
 * which every booking and every payment start of the account takes.
 */
export const findOwnBookings = Effect.fn("reservation.findOwnBookings")(
  function* (input: {
    readonly authorAccountId: CustomerAccountId;
    readonly reservation: WorkspaceTableAssignmentReservation;
  }) {
    const reservations = yield* WorkspaceReservationRepository;
    const live = yield* reservations.findLiveBookingsOfAuthor({
      authorAccountId: input.authorAccountId,
      kind: input.reservation.kind,
    });
    if (live.length === 0) return [];

    const requested = yield* getWorkspaceReservationInterval(input.reservation);
    const span = {
      startsAt: Temporal.Instant.from(requested.startsAt),
      endsAt: Temporal.Instant.from(requested.endsAt),
    };
    const dotypos = yield* DotyposService;
    const listed = yield* dotypos.listActiveReservationsOverlapping({
      startDate: new Date(span.startsAt.epochMilliseconds),
      endDate: new Date(span.endsAt.epochMilliseconds),
    });
    const atThatTime = new Set(
      listed
        .filter((record) =>
          Option.exists(
            decodeBookedReservation(record).occupiedInterval,
            (booked) => isSameTime(input.reservation, span, booked)
          )
        )
        .map(({ id }) => id)
    );
    const own = yield* Effect.forEach(
      live.filter(({ dotyposReservationId }) =>
        atThatTime.has(dotyposReservationId)
      ),
      ({ id }) => reservations.findById(id)
    );
    return own
      .filter((reservation) => reservation !== null)
      .filter((reservation) => isSamePlace(input.reservation, reservation));
  }
);
