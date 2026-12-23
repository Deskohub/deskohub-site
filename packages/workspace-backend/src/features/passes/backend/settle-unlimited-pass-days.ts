import {
  type DotyposCustomerId,
  type DotyposReservation,
  type DotyposReservationId,
  DotyposService,
} from "@deskohub/dotypos";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import { getWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import {
  currentInstant,
  type PlainDate,
  plainDateStringSchema,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { asc, eq } from "drizzle-orm";
import { Effect, Option } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import {
  type passPurchases,
  type WorkspaceReservationRow,
  workspaceReservations,
} from "../../../db/schema";
import { decodeBookedStart } from "../../reservation/backend/booked-reservation";
import { isAttachedPassDayBooking } from "./match-unlimited-pass-day-hold";
import { endReleasedPassDay } from "./unlimited-pass-day-transitions";

export type PassDay = WorkspaceReservationRow & {
  readonly serviceDate: NonNullable<WorkspaceReservationRow["serviceDate"]>;
  readonly passDayTableId: NonNullable<
    WorkspaceReservationRow["passDayTableId"]
  >;
};

type AttachedPassDay = PassDay & {
  readonly dotyposReservationId: DotyposReservationId;
};

type Purchase = typeof passPurchases.$inferSelect;

export const readUnlimitedPassDays = Effect.fn("readUnlimitedPassDays")(
  function* (orderId: OrderId) {
    const { db } = yield* WorkspaceDatabase;
    const rows = yield* db
      .select()
      .from(workspaceReservations)
      .where(eq(workspaceReservations.passId, orderId))
      .orderBy(asc(workspaceReservations.serviceDate));
    return rows.filter(
      (row): row is PassDay =>
        row.serviceDate !== null && row.passDayTableId !== null
    );
  }
);

/** Whether Workspace has ended the day, so no change to the pass concerns it. */
export const isEndedPassDay = ({
  reservationState,
}: Pick<PassDay, "reservationState">) =>
  reservationState === "cancelled" || reservationState === "hold_expired";

/** The exclusive end of the dates the member keeps; none when they keep none. */
export const passAccessEnd = ({
  status,
  accessEndsOn,
  validFrom,
  validUntil,
}: Pick<Purchase, "status" | "accessEndsOn" | "validFrom" | "validUntil">):
  | PlainDate
  | undefined => {
  const end = status === "active" ? validUntil : accessEndsOn;
  return end && end > validFrom ? end : undefined;
};

/** The dates of the days a change books, which its rollback cancels. */
export type BookedByChange = ReadonlySet<PlainDate>;

type SettleOptions = {
  readonly booked?: BookedByChange;
  /** The new holder, who may already have some bookings of a pending transfer. */
  readonly recipientId?: DotyposCustomerId;
};

/** A day whose booking Dotypos still shows for the member. */
export type HeldPassDay = {
  readonly _tag: "held";
  readonly day: AttachedPassDay;
  readonly booking: DotyposReservation;
  /** The date Dotypos shows, which staff may have changed. */
  readonly bookedOn: PlainDate;
};

type EndedPassDay = {
  readonly _tag: "cancelled" | "passed" | "another-customer";
};

/**
 * Judges one booking of a pass day. Every change to a pass uses this answer,
 * and asks for it again against the version it writes.
 */
export const judgePassDayBooking = (
  purchase: Purchase,
  day: AttachedPassDay,
  booking: DotyposReservation | undefined,
  now: Temporal.Instant,
  { booked, recipientId }: SettleOptions = {}
): HeldPassDay | EndedPassDay => {
  if (!booking || booking.status === "CANCELLED") return { _tag: "cancelled" };
  const bookedOn = Option.match(decodeBookedStart(booking), {
    onNone: () => day.serviceDate,
    onSome: (start) =>
      plainDateStringSchema.make(getWorkspaceDate(start).toString()),
  });
  const today = getWorkspaceDate(now).toString();
  const accessEnd = passAccessEnd(purchase);
  // A past day of the pass is its history. A booking a change or an unpaid
  // purchase made was never the member's, so it can still be cancelled.
  const isHistory =
    day.serviceDate < today &&
    accessEnd !== undefined &&
    day.serviceDate < accessEnd;
  const isUngranted =
    booked?.has(day.serviceDate) === true ||
    purchase.status === "void" ||
    purchase.status === "pending_payment";
  if (bookedOn < today && !isHistory && !isUngranted) return { _tag: "passed" };
  const isTheirs = [day.dotyposCustomerId, recipientId].some(
    (customerId) =>
      customerId !== undefined &&
      isAttachedPassDayBooking(booking, {
        reservationId: day.dotyposReservationId,
        customerId,
      })
  );
  return isTheirs
    ? { _tag: "held", day, booking, bookedOn }
    : { _tag: "another-customer" };
};

const readBookings = Effect.fnUntraced(function* (
  ids: readonly DotyposReservationId[]
) {
  const dotypos = yield* DotyposService;
  if (ids.length === 0) return new Map<string, DotyposReservation>();
  const found = new Map(
    yield* dotypos.getReservationsByIds(ids, { concurrency: 1 })
  );
  // A list can omit a booking. Only its own address proves it is gone.
  for (const id of ids) {
    if (found.has(id)) continue;
    const booking = yield* dotypos.getReservationWithoutCustomer(id).pipe(
      Effect.catchIf(
        (error) =>
          error._tag === "DotyposRejected" && error.reason === "not-found",
        () => Effect.succeed(undefined)
      )
    );
    if (booking) found.set(id, booking);
  }
  return found;
});

/**
 * The first step of every change to a pass, its rollbacks and its retries,
 * under the pass fulfillment section. Reads the live booking of each day and
 * ends the days whose booking is cancelled, has passed, or belongs to another
 * customer, without writing to Dotypos. The change works only from the days
 * this returns, and fails here when Dotypos cannot be read.
 */
export const settleUnlimitedPassDays = Effect.fn("settleUnlimitedPassDays")(
  function* (purchase: Purchase, options: SettleOptions = {}) {
    const active = (yield* readUnlimitedPassDays(purchase.id)).filter(
      (day) => !isEndedPassDay(day)
    );
    const attached = active.filter(
      (day): day is AttachedPassDay => day.dotyposReservationId !== null
    );
    const bookings = yield* readBookings(
      attached.map((day) => day.dotyposReservationId)
    );
    const now = yield* currentInstant;
    const held: HeldPassDay[] = [];
    const givenAway: PlainDate[] = [];
    for (const day of attached) {
      const judged = judgePassDayBooking(
        purchase,
        day,
        bookings.get(day.dotyposReservationId),
        now,
        options
      );
      if (judged._tag === "held") {
        held.push(judged);
        continue;
      }
      if (judged._tag === "another-customer") {
        givenAway.push(day.serviceDate);
        yield* Effect.logWarning(
          "Unlimited pass day booking belongs to another customer"
        );
      }
      yield* endReleasedPassDay(day, day.dotyposReservationId, now, {
        bookingPassed: judged._tag === "passed",
      });
    }
    return {
      held,
      /** Days whose booking number is not stored, so nothing can be read. */
      unattached: active.filter((day) => day.dotyposReservationId === null),
      /** Dates whose booking staff gave to another customer: it stays. */
      givenAway,
    };
  }
);

export type SettledPassDays = Effect.Success<
  ReturnType<typeof settleUnlimitedPassDays>
>;
