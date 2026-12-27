import {
  type DotyposReservation,
  DotyposService,
  dotyposFailureLogFields,
} from "@deskohub/dotypos";
import { hasOpenSpaceMoveMarker } from "@deskohub/workspace-domain/features/reservation/open-space-move-marker";
import { Effect } from "effect";
import type { WorkspaceReservation } from "../../../reservation/backend/workspace-reservation.repository";
import {
  replacedHoldCreationCode,
  unconfirmedHoldCreationCode,
} from "../../../reservation/backend/workspace-reservation.repository";
import { noteNamesPaymentOrder } from "../reservation/order-reservation-note";

/**
 * A creation this old whose request recorded no outcome belongs to a crashed
 * or killed process. A fresher one may still be waiting for Dotypos.
 */
const interruptedHoldCreationAfter = { minutes: 10 } as const;

/**
 * Whether Dotypos may hold a booking for the reservation that Workspace never
 * learned about: the reply to its creation was lost, or its request died.
 * Team Tables and pass days keep their own records and settle there.
 */
export const isUnconfirmedHoldCreation = (
  reservation: WorkspaceReservation,
  now: Temporal.Instant
) =>
  reservation.reservationState === "creating_hold" &&
  !reservation.dotyposReservationId &&
  !reservation.passId &&
  reservation.reservationDetails.kind !== "table" &&
  (reservation.failureCode === unconfirmedHoldCreationCode ||
    reservation.failureCode === replacedHoldCreationCode ||
    Temporal.Instant.compare(
      reservation.updatedAt.add(interruptedHoldCreationAfter),
      now
    ) <= 0);

/**
 * What Dotypos holds for a reservation whose creation is unconfirmed:
 *
 * - `none`: no booking names the order. It may still arrive late.
 * - `found`: the one booking to act on, as Workspace created it, or confirmed
 *   or cancelled by staff.
 * - `staff`: several active bookings name the order, or staff changed the
 *   unconfirmed one. Workspace may neither adopt nor cancel it.
 */
type UnconfirmedHold =
  | { readonly kind: "none" }
  | { readonly kind: "found" | "staff"; readonly record: DotyposReservation };

/**
 * Dotypos stamps a new booking's `versionDate` about ten microseconds after
 * its `created`, and moves only `versionDate` on a change. Nobody finds and
 * changes a booking within this time of its creation.
 */
const creationStampsWithinMilliseconds = 1000;

/** A booking without both stamps isn't proven untouched. */
const isUntouched = ({ created, versionDate }: DotyposReservation) =>
  created !== undefined &&
  versionDate !== undefined &&
  Math.abs(Date.parse(versionDate) - Date.parse(created)) <
    creationStampsWithinMilliseconds;

/** A stay booked today can have started before its reservation was drafted. */
const startsBeforeDraftedBy = { hours: 48 } as const;

/**
 * Looks up the bookings that name the reservation's order in their note, among
 * its customer's. One list request.
 */
export const findUnconfirmedHold = Effect.fn("findUnconfirmedHold")(function* (
  reservation: WorkspaceReservation
) {
  const dotypos = yield* DotyposService;
  const named = (yield* dotypos
    .listReservations({
      customerId: reservation.dotyposCustomerId,
      startsAtOrAfter: reservation.createdAt
        .subtract(startsBeforeDraftedBy)
        .toString({ smallestUnit: "second" }),
    })
    .pipe(
      Effect.tapError((failure) =>
        Effect.logWarning("Unconfirmed reservation hold lookup failed", {
          orderId: reservation.id,
          ...dotyposFailureLogFields(failure),
        })
      )
    )).filter(
    ({ note }) =>
      !hasOpenSpaceMoveMarker(note) &&
      noteNamesPaymentOrder(note, reservation.id)
  );
  const active = named.filter(({ status }) => status !== "CANCELLED");
  const record = active[0] ?? named[0];
  if (!record) return { kind: "none" } satisfies UnconfirmedHold;
  const isStaffs =
    active.length > 1 || (record.status === "NEW" && !isUntouched(record));
  if (isStaffs) {
    yield* Effect.logError(
      "Unconfirmed reservation hold left for staff: Dotypos bookings changed or repeat",
      {
        orderId: reservation.id,
        dotyposReservationIds: active.map(({ id }) => id),
      }
    );
  }
  return {
    kind: isStaffs ? "staff" : "found",
    record,
  } satisfies UnconfirmedHold;
});
