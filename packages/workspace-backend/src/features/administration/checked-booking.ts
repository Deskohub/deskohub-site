import type {
  DotyposCustomer,
  DotyposReadFailure,
  DotyposReservation,
  DotyposService,
} from "@deskohub/dotypos";
import { Data, DateTime, Effect, Option } from "effect";
import { decodeBookedReservation } from "../reservation/backend/booked-reservation";
import type { ReservationRecord } from "../reservation/backend/reservation-record";
import type { WorkspaceReservationDetails } from "../reservation/backend/workspace-reservation.service";
import { describeAdministrationCustomer } from "./customer-identity";

/** Dotypos no longer holds the booking a staff change was checked against. */
export class CheckedBookingChanged extends Data.TaggedError(
  "CheckedBookingChanged"
)<{
  /** Dotypos holds the changed booking as cancelled. */
  readonly cancelled: boolean;
}> {}

/** Everything about a live booking that staff confirm, except its status. */
const getSubject = (
  booking: ReservationRecord,
  customer: DotyposCustomer,
  now: Date
) => {
  const { end, seats, start } = decodeBookedReservation(booking);
  return JSON.stringify([
    describeAdministrationCustomer(customer, now),
    booking._tableId ?? null,
    ...[start, end].map((at) =>
      Option.getOrNull(Option.map(at, (instant) => instant.epochMilliseconds))
    ),
    Option.getOrNull(seats),
  ]);
};

/**
 * Accepts the booking Dotypos holds now only while it is the one `checked`
 * read: the same customer, name and contact, table, time and seats. Its
 * customer is read here too, because a booking's Dotypos version and ETag
 * don't change with the customer's name. The time is the one Dotypos holds,
 * early setup included.
 */
export const requireCheckedBooking = Effect.fn("requireCheckedBooking")(
  function* (
    dotypos: Pick<DotyposService["Service"], "getCustomer">,
    checked: Pick<WorkspaceReservationDetails, "booking" | "customer">,
    live: DotyposReservation
  ): Effect.fn.Return<void, CheckedBookingChanged | DotyposReadFailure> {
    const customer =
      live._customerId === checked.customer.id
        ? yield* dotypos.getCustomer(checked.customer.id)
        : Option.none();
    const now = yield* DateTime.nowAsDate;
    if (
      Option.isNone(customer) ||
      getSubject(live, customer.value, now) !==
        getSubject(checked.booking, checked.customer, now)
    ) {
      return yield* new CheckedBookingChanged({
        cancelled: live.status === "CANCELLED",
      });
    }
  }
);
