import {
  type DotyposCustomerId,
  type DotyposReservation,
  type DotyposReservationId,
  DotyposService,
  retryDotyposRead,
} from "@deskohub/dotypos";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import { getWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import {
  currentInstant,
  type PlainDate,
  plainDateStringSchema,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { asc, eq } from "drizzle-orm";
import { Data, Effect, Option } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import {
  type passPurchases,
  type WorkspaceReservationRow,
  workspaceReservations,
} from "../../../db/schema";
import type { LostPassDayReason } from "../../../db/schema/pass-administration-changes";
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

type PassDayState = PassDay["reservationState"];

/** The states of a day Workspace has ended, so no change to the pass concerns it. */
export const endedPassDayStates: readonly PassDayState[] = [
  "cancelled",
  "hold_expired",
];

export const isEndedPassDay = ({
  reservationState,
}: Pick<PassDay, "reservationState">) =>
  endedPassDayStates.includes(reservationState);

/** The date Dotypos shows for the booking of a pass day, which staff may have changed. */
export const passDayBookedOn = (
  { serviceDate }: Pick<PassDay, "serviceDate">,
  booking: DotyposReservation
): PlainDate =>
  Option.match(decodeBookedStart(booking), {
    onNone: () => serviceDate,
    onSome: (start) =>
      plainDateStringSchema.make(getWorkspaceDate(start).toString()),
  });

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

export type SettleOptions = {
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

/** Staff changed the booking after the change read it, so the next try judges it again. */
export class PassDayBookingChanged extends Data.TaggedError(
  "PassDayBookingChanged"
) {}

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
): HeldPassDay | { readonly _tag: LostPassDayReason } => {
  if (!booking || booking.status === "CANCELLED") return { _tag: "cancelled" };
  const bookedOn = passDayBookedOn(day, booking);
  const today = getWorkspaceDate(now).toString();
  const accessEnd = passAccessEnd(purchase);
  // A past day of the pass is its history, unless staff moved its booking past
  // the end: that visit may have taken place, so it is left alone. A booking a
  // change or an unpaid purchase made was never the member's, so it can still
  // be cancelled.
  const isHistory =
    day.serviceDate < today &&
    accessEnd !== undefined &&
    day.serviceDate < accessEnd &&
    bookedOn < accessEnd;
  const isUngranted =
    booked?.has(day.serviceDate) === true ||
    purchase.status === "void" ||
    purchase.status === "pending_payment";
  const isTheirs = [day.dotyposCustomerId, recipientId].some(
    (customerId) =>
      customerId !== undefined &&
      isAttachedPassDayBooking(booking, {
        reservationId: day.dotyposReservationId,
        customerId,
      })
  );
  if (!isTheirs) return { _tag: "givenAway" };
  return bookedOn < today && !isHistory && !isUngranted
    ? { _tag: "passed" }
    : { _tag: "held", day, booking, bookedOn };
};

/** The live bookings of pass days by number. Fails when Dotypos cannot be read. */
export const readPassDayBookings = Effect.fnUntraced(function* (
  ids: readonly DotyposReservationId[],
  /** `retried` when a brief Dotypos error must not end what the caller does. */
  { retried = false }: { readonly retried?: boolean } = {}
) {
  const dotypos = yield* DotyposService;
  if (ids.length === 0) return new Map<string, DotyposReservation>();
  const list = dotypos.getReservationsByIds(ids, { concurrency: 1 });
  const found = new Map(yield* retried ? retryDotyposRead(list) : list);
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

type LostPassDay = {
  readonly day: AttachedPassDay;
  readonly reason: LostPassDayReason;
};

/**
 * Reads the live booking of each day of a pass and judges it, without writing
 * anything. Fails when Dotypos cannot be read. `endLostPassDays` must end the
 * lost days before a change works from the others.
 */
export const judgeUnlimitedPassDays = Effect.fn("judgeUnlimitedPassDays")(
  function* (purchase: Purchase, options: SettleOptions = {}) {
    const active = (yield* readUnlimitedPassDays(purchase.id)).filter(
      (day) => !isEndedPassDay(day)
    );
    const attached = active.filter(
      (day): day is AttachedPassDay => day.dotyposReservationId !== null
    );
    const bookings = yield* readPassDayBookings(
      attached.map((day) => day.dotyposReservationId)
    );
    const now = yield* currentInstant;
    const held: HeldPassDay[] = [];
    const lost: LostPassDay[] = [];
    for (const day of attached) {
      const judged = judgePassDayBooking(
        purchase,
        day,
        bookings.get(day.dotyposReservationId),
        now,
        options
      );
      if (judged._tag === "held") held.push(judged);
      else lost.push({ day, reason: judged._tag });
    }
    return {
      held,
      lost,
      /** Days whose booking number is not stored, so nothing can be read. */
      unattached: active.filter((day) => day.dotyposReservationId === null),
    };
  }
);

export type SettledPassDays = Omit<
  Effect.Success<ReturnType<typeof judgeUnlimitedPassDays>>,
  "lost"
>;

export type LostPassDates = Readonly<
  Record<LostPassDayReason, readonly PlainDate[]>
>;

/**
 * The only place that ends a day the member lost: its booking was cancelled,
 * has passed, or belongs to another customer. `record` stores why in the same
 * transaction, so a day never ends without its reason. Dotypos is not written.
 */
export const endLostPassDays = Effect.fn("endLostPassDays")(function* <A, E, R>(
  lost: readonly LostPassDay[],
  record: (dates: LostPassDates) => Effect.Effect<A, E, R>
) {
  const { transaction } = yield* WorkspaceDatabase;
  return yield* transaction(
    Effect.gen(function* () {
      const now = yield* currentInstant;
      for (const { day, reason } of lost) {
        const ended = yield* endReleasedPassDay(
          day,
          day.dotyposReservationId,
          now,
          { bookingPassed: reason === "passed" }
        );
        if (!ended) return yield* new PassDayBookingChanged();
      }
      const datesLost = (why: LostPassDayReason) =>
        lost.flatMap(({ day, reason }) => {
          // A change was already cancelling this day, so it is no surprise to
          // staff unless its booking stays with another customer.
          const isExpected =
            reason !== "givenAway" && day.reservationState === "cancelling";
          return reason === why && !isExpected ? [day.serviceDate] : [];
        });
      return yield* record({
        givenAway: datesLost("givenAway"),
        cancelled: datesLost("cancelled"),
        passed: datesLost("passed"),
      });
    })
  );
});

/**
 * The first step of every change to a pass, its rollbacks and its retries,
 * under the pass fulfillment section. The change works only from the days this
 * returns, and fails here when Dotypos cannot be read.
 */
export const settleUnlimitedPassDays = Effect.fn("settleUnlimitedPassDays")(
  function* <A, E, R>(
    purchase: Purchase,
    options: SettleOptions,
    record: (dates: LostPassDates) => Effect.Effect<A, E, R>
  ) {
    const { lost, ...settled } = yield* judgeUnlimitedPassDays(
      purchase,
      options
    );
    return { settled, recorded: yield* endLostPassDays(lost, record) };
  }
);
