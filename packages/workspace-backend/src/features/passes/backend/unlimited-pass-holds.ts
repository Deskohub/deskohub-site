import {
  type DotyposReservation,
  DotyposService,
  retryDotyposRead,
} from "@deskohub/dotypos";
import { passValidityEnd } from "@deskohub/workspace-domain/features/passes/admin/pass-adjustments";
import {
  ambiguousPassDayHoldCode,
  givenAwayPassDayCode,
  rejectedPassDayHoldCode,
} from "@deskohub/workspace-domain/features/passes/pass-day-marker";
import {
  type PassTier,
  unlimitedPassDays,
} from "@deskohub/workspace-domain/features/passes/pass-offer";
import { getCoworkReservationInterval } from "@deskohub/workspace-domain/features/reservation/cowork-reservation-time";
import { getWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import { unconfirmedHoldCreationLifetime } from "@deskohub/workspace-domain/features/reservation/reservation-hold-deadline";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import {
  currentInstant,
  type PlainDate,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { and, eq, inArray, isNotNull, or } from "drizzle-orm";
import { Data, Effect, Array as EffectArray, Result } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import { type passPurchases, workspaceReservations } from "../../../db/schema";
import { hasUnlimitedPassFirstDayEnded } from "./entry-pack-settlement";
import {
  hasUnlimitedPassDayMarker,
  isAttachedPassDayBooking,
} from "./match-unlimited-pass-day-hold";
import { recordAmbiguousPassDayHolds } from "./pass-day-hold-ownership";
import { passDayMoveJournal } from "./pass-day-move-journal";
import {
  type BookedByChange,
  type HeldPassDay,
  judgePassDayBooking,
  type PassDay,
  PassDayBookingChanged,
  passAccessEnd,
  readUnlimitedPassDays,
  type SettledPassDays,
  settleUnlimitedPassDays,
} from "./settle-unlimited-pass-days";
import {
  bookPassDay,
  endReleasedPassDay,
  keepClaimedPassDay,
  matchesPassDayAttempt,
} from "./unlimited-pass-day-transitions";
import {
  createUnlimitedPassDayHold,
  listUnlimitedPassDayHolds,
  matchesUnlimitedPassDayHold,
} from "./unlimited-pass-dotypos-holds";

export class UnlimitedPassHoldsUnavailable extends Data.TaggedError(
  "UnlimitedPassHoldsUnavailable"
)<{
  readonly reason: "expired" | "unfinished" | "changed";
  readonly blockingDates?: readonly PlainDate[];
}> {}

type Purchase = typeof passPurchases.$inferSelect;

const providerDay = (row: PassDay, tier: PassTier) => ({
  serviceDate: Temporal.PlainDate.from(row.serviceDate),
  tableId: row.passDayTableId,
  interval: getCoworkReservationInterval(
    tier === "open-space" ? tier : "reserved-desk",
    row.serviceDate
  ),
});

const passDayHold = (
  purchase: Pick<Purchase, "id" | "tier">,
  row: PassDay
) => ({
  passId: purchase.id,
  customerId: row.dotyposCustomerId,
  day: providerDay(row, purchase.tier),
  generation: row.passDayHoldGeneration,
});

const findUnboundPassDayHolds = (
  records: readonly DotyposReservation[],
  hold: ReturnType<typeof passDayHold>
) =>
  EffectArray.dedupeWith(
    records.filter(
      (record) =>
        // A legacy marker cannot associate a cancelled record with this attempt.
        (hold.generation !== null || record.status !== "CANCELLED") &&
        matchesUnlimitedPassDayHold(record, hold)
    ),
    (left, right) => left.id === right.id
  );

/** Check the issued day rows again in the payment admission transaction. */
export const readPayableUnlimitedHolds = Effect.fn("readPayableUnlimitedHolds")(
  function* (
    purchase: Pick<Purchase, "id" | "status" | "validFrom" | "holdsExpireAt">
  ) {
    const rows = yield* readUnlimitedPassDays(purchase.id);
    const now = yield* currentInstant;
    if (
      !purchase.holdsExpireAt ||
      Temporal.Instant.compare(now, purchase.holdsExpireAt) >= 0
    ) {
      return yield* new UnlimitedPassHoldsUnavailable({ reason: "expired" });
    }
    if (purchase.status !== "pending_payment") {
      return yield* new UnlimitedPassHoldsUnavailable({ reason: "changed" });
    }
    const expiredDates = rows.flatMap((row) =>
      row.reservationHoldExpiresAt &&
      Temporal.Instant.compare(now, row.reservationHoldExpiresAt) >= 0
        ? [row.serviceDate]
        : []
    );
    if (expiredDates.length > 0) {
      return yield* new UnlimitedPassHoldsUnavailable({
        reason: "expired",
        blockingDates: expiredDates,
      });
    }
    const start = Temporal.PlainDate.from(purchase.validFrom);
    const holds = rows.flatMap((row, index) =>
      row.reservationState === "held" &&
      row.serviceDate === start.add({ days: index }).toString() &&
      row.dotyposReservationId &&
      row.reservationHoldExpiresAt
        ? [{ ...row, dotyposReservationId: row.dotyposReservationId }]
        : []
    );
    if (rows.length !== unlimitedPassDays || holds.length !== rows.length) {
      return yield* new UnlimitedPassHoldsUnavailable({ reason: "unfinished" });
    }
    return holds;
  }
);

/** Provider confirmation happens before sending a payment request. */
export const reconfirmUnlimitedPassHolds = Effect.fn(
  "reconfirmUnlimitedPassHolds"
)(function* (
  purchase: Pick<
    Purchase,
    "id" | "status" | "validFrom" | "holdsExpireAt" | "tier"
  >
) {
  if (hasUnlimitedPassFirstDayEnded(purchase, yield* currentInstant)) {
    return yield* new UnlimitedPassHoldsUnavailable({ reason: "changed" });
  }
  const holds = yield* readPayableUnlimitedHolds(purchase);
  const dotypos = yield* DotyposService;
  const lookup = yield* dotypos
    .getReservationsByIds(
      holds.map((hold) => hold.dotyposReservationId),
      { concurrency: 1 }
    )
    .pipe(retryDotyposRead, Effect.result);
  if (hasUnlimitedPassFirstDayEnded(purchase, yield* currentInstant)) {
    return yield* new UnlimitedPassHoldsUnavailable({ reason: "changed" });
  }
  if (Result.isFailure(lookup)) return yield* lookup.failure;
  const provider = lookup.success;
  for (const hold of holds) {
    const reservation = provider.get(hold.dotyposReservationId);
    if (
      reservation &&
      (reservation.status !== "NEW" ||
        !isAttachedPassDayBooking(reservation, {
          reservationId: hold.dotyposReservationId,
          customerId: hold.dotyposCustomerId,
        }))
    ) {
      return yield* new UnlimitedPassHoldsUnavailable({ reason: "changed" });
    }
  }
  if (holds.some((hold) => !provider.has(hold.dotyposReservationId))) {
    return yield* new UnlimitedPassHoldsUnavailable({ reason: "unfinished" });
  }
});

type PassDayRange = { readonly from: PlainDate; readonly until: PlainDate };

const spanOf = (rows: readonly PassDay[]): PassDayRange | undefined => {
  const [first] = rows;
  const last = rows.at(-1);
  return (
    first &&
    last && {
      from: first.serviceDate,
      until: passValidityEnd(last.serviceDate),
    }
  );
};

const observePassDayHolds = (
  purchase: Purchase,
  rows: readonly PassDay[],
  range?: PassDayRange
) =>
  Effect.uninterruptibleMask(
    Effect.fnUntraced(function* (restore) {
      const first = rows.find((day) => day.passDayHoldRequestedAt);
      const records = first
        ? yield* restore(
            listUnlimitedPassDayHolds({
              passId: purchase.id,
              customerId: first.dotyposCustomerId,
              startDate: Temporal.PlainDate.from(
                range?.from ?? purchase.validFrom
              ),
              ...(range && {
                endsBefore: Temporal.PlainDate.from(range.until),
              }),
            })
          )
        : [];
      const observed = rows
        .filter(
          (row) => row.passDayHoldRequestedAt && !row.dotyposReservationId
        )
        .map((row) => ({
          row,
          matches: findUnboundPassDayHolds(records, passDayHold(purchase, row)),
        }));
      // Record the full lookup before expiry or a failed day can end the batch.
      const { db } = yield* WorkspaceDatabase;
      yield* recordAmbiguousPassDayHolds(
        db,
        observed.flatMap(({ row, matches }) =>
          row.passDayHoldRequestedAt && matches.length > 1
            ? [
                {
                  passId: purchase.id,
                  serviceDate: row.serviceDate,
                  holdGeneration: row.passDayHoldGeneration,
                  holdRequestedAt: row.passDayHoldRequestedAt,
                },
              ]
            : []
        )
      );
      return {
        records,
        matches: new Map(
          observed.map(({ row, matches }) => [row.id, matches] as const)
        ),
      };
    })
  );

/** Runs inside the pass-order section after the local intent transaction commits. */
export const attemptUnlimitedPassHolds = Effect.fn("attemptUnlimitedPassHolds")(
  function* (purchase: Purchase, booked?: BookedByChange) {
    const { db } = yield* WorkspaceDatabase;
    const rows = (yield* readUnlimitedPassDays(purchase.id)).filter(
      (day) => !booked || booked.has(day.serviceDate)
    );
    if (
      rows.length !== (booked?.size ?? unlimitedPassDays) ||
      (!booked && purchase.status !== "pending_payment")
    ) {
      return yield* new UnlimitedPassHoldsUnavailable({ reason: "unfinished" });
    }
    const { matches } = yield* observePassDayHolds(
      purchase,
      rows.filter(
        (row) =>
          !row.dotyposReservationId &&
          row.failureCode !== ambiguousPassDayHoldCode
      ),
      booked && spanOf(rows)
    );
    const attachHold = Effect.fnUntraced(function* (row: PassDay) {
      if (row.failureCode === ambiguousPassDayHoldCode) {
        return yield* new UnlimitedPassHoldsUnavailable({
          reason: "unfinished",
        });
      }
      if (
        row.dotyposReservationId &&
        (row.reservationState === "held" ||
          (booked &&
            (row.reservationState === "confirming" ||
              row.reservationState === "confirmed")))
      )
        return;
      if (row.reservationState !== "creating_hold") {
        return yield* new UnlimitedPassHoldsUnavailable({
          reason: "changed",
          blockingDates: [row.serviceDate],
        });
      }
      const now = yield* currentInstant;
      if (
        !row.reservationHoldExpiresAt ||
        Temporal.Instant.compare(now, row.reservationHoldExpiresAt) >= 0
      ) {
        return yield* new UnlimitedPassHoldsUnavailable({
          reason: "expired",
          blockingDates: [row.serviceDate],
        });
      }
      let attempt = row;
      let hold = passDayHold(purchase, attempt);
      let attached: DotyposReservation;
      if (row.passDayHoldRequestedAt) {
        const observed = matches.get(row.id);
        if (observed?.length !== 1 || !observed[0]) {
          return yield* new UnlimitedPassHoldsUnavailable({
            reason: "unfinished",
          });
        }
        attached = observed[0];
      } else {
        const generation = row.passDayHoldGeneration ?? crypto.randomUUID();
        const [claimed] = yield* db
          .update(workspaceReservations)
          .set({
            passDayHoldGeneration: generation,
            passDayHoldRequestedAt: now,
            updatedAt: now,
          })
          .where(matchesPassDayAttempt(row))
          .returning({ id: workspaceReservations.id });
        if (!claimed)
          return yield* new UnlimitedPassHoldsUnavailable({
            reason: "changed",
            blockingDates: [row.serviceDate],
          });
        attempt = {
          ...row,
          passDayHoldGeneration: generation,
          passDayHoldRequestedAt: now,
        };
        hold = passDayHold(purchase, attempt);
        attached = yield* createUnlimitedPassDayHold({
          ...hold,
          generation,
          ...(booked && { singleAttempt: true }),
          coffee:
            purchase.tier !== "open-space" || purchase.unlimitedCoffee === true,
        }).pipe(
          Effect.tapError((error) =>
            error._tag === "DotyposUncertain"
              ? Effect.void
              : Effect.gen(function* () {
                  const failedAt = yield* currentInstant;
                  yield* db
                    .update(workspaceReservations)
                    .set({
                      failureCode: rejectedPassDayHoldCode,
                      reservationState: "hold_expired",
                      reservationHoldExpiredAt: failedAt,
                      updatedAt: failedAt,
                    })
                    .where(matchesPassDayAttempt(attempt));
                })
          )
        );
      }
      if (
        attached.status !== "NEW" ||
        !matchesUnlimitedPassDayHold(attached, hold)
      ) {
        return yield* new UnlimitedPassHoldsUnavailable({
          reason: "changed",
          blockingDates: [row.serviceDate],
        });
      }
      const [saved] = yield* db
        .update(workspaceReservations)
        .set({
          dotyposReservationId: attached.id,
          reservationState: "held",
          reservationCreatedAt: now,
          updatedAt: now,
        })
        .where(matchesPassDayAttempt(attempt))
        .returning({ id: workspaceReservations.id });
      if (!saved) {
        return yield* new UnlimitedPassHoldsUnavailable({
          reason: "changed",
          blockingDates: [row.serviceDate],
        });
      }
    });
    for (const pair of EffectArray.chunksOf(rows, 2)) {
      const outcomes = yield* Effect.forEach(
        pair,
        (row) => Effect.result(attachHold(row)),
        { concurrency: 2 }
      );
      const failure = outcomes.find(Result.isFailure);
      if (!failure) continue;
      return {
        failure: failure.failure,
        blockingDates: outcomes.flatMap((outcome) =>
          Result.isFailure(outcome) &&
          outcome.failure._tag === "UnlimitedPassHoldsUnavailable"
            ? (outcome.failure.blockingDates ?? [])
            : []
        ),
      };
    }
    if (!booked) yield* readPayableUnlimitedHolds(purchase);
  },
  Effect.result,
  Effect.map((result) =>
    Result.isSuccess(result)
      ? result.success
      : { failure: result.failure, blockingDates: [] }
  )
);

export const createUnlimitedPassHolds = Effect.fn("createUnlimitedPassHolds")(
  function* (purchase: Purchase) {
    const attempt = yield* attemptUnlimitedPassHolds(purchase);
    if (attempt) return yield* attempt.failure;
  }
);

/**
 * Finds the bookings of days whose number was never stored, even those staff
 * have since edited, by the marker only that attempt wrote. Staff may have moved a
 * booking to any date and customer, so this reads everything from a week
 * before the first of those requests, which includes dates that have passed.
 */
export const findMarkedPassDayBookings = Effect.fnUntraced(function* (
  days: readonly PassDay[]
) {
  const found = new Map<PassDay["id"], readonly DotyposReservation[]>();
  const [firstRequest] = days
    .flatMap(({ passDayHoldRequestedAt }) => passDayHoldRequestedAt ?? [])
    .toSorted(Temporal.Instant.compare);
  if (!firstRequest) return found;
  const dotypos = yield* DotyposService;
  const records = yield* dotypos.listReservations({
    startsAtOrAfter: getWorkspaceDate(firstRequest)
      .subtract({ weeks: 1 })
      .toZonedDateTime(workspaceSiteConstants.location.timeZone)
      .toInstant()
      .toString(),
  });
  for (const { id, passId, serviceDate, passDayHoldGeneration } of days) {
    if (!passId || !passDayHoldGeneration) continue;
    found.set(
      id,
      records.filter((record) =>
        hasUnlimitedPassDayMarker(
          record,
          passId,
          Temporal.PlainDate.from(serviceDate),
          passDayHoldGeneration
        )
      )
    );
  }
  return found;
});

/**
 * Whether a booking Workspace asked for and can't find was never made. A lost
 * request can still arrive late, so the day waits as long as an ordinary hold.
 */
const isBookingNeverMade = (
  { passDayHoldRequestedAt }: PassDay,
  checkedAt: Temporal.Instant
) =>
  passDayHoldRequestedAt !== null &&
  Temporal.Instant.compare(
    checkedAt,
    passDayHoldRequestedAt.add(unconfirmedHoldCreationLifetime)
  ) >= 0;

/**
 * The one booking whose cancellation ends the day. A day that got two bookings
 * waits until staff cancelled all but one, and until Dotypos shows them all:
 * a booking it leaves out may still hold a seat.
 */
const findBookingToRelease = (
  { failureCode }: PassDay,
  bookings: readonly DotyposReservation[]
) => {
  if (bookings.length <= 1)
    return failureCode === ambiguousPassDayHoldCode ? undefined : bookings[0];
  const live = bookings.filter(({ status }) => status !== "CANCELLED");
  return live.length <= 1 ? (live[0] ?? bookings[0]) : undefined;
};

/**
 * Cancels the bookings of the days a change ends. With `booked` it is a
 * rollback and cancels every booking the change made, wherever staff moved it.
 * Otherwise it cancels the days Dotypos shows on or after the end of the
 * member's access. Any other day stays active, so a later change finds it.
 *
 * Runs under the pass fulfillment section. Returns the dates still unresolved,
 * for staff to check: every day that did not end. An uncertain POST keeps its
 * day allocated until its booking is observed, or for a day when none ever is.
 * A day with two bookings waits until staff cancel the extra ones.
 */
export const releaseSettledPassDays = Effect.fn("releaseSettledPassDays")(
  function* (
    purchase: Purchase,
    settled: SettledPassDays,
    booked?: BookedByChange
  ) {
    const { db } = yield* WorkspaceDatabase;
    const dotypos = yield* DotyposService;
    const accessEnd = booked ? undefined : passAccessEnd(purchase);
    const isReleased = (day: PassDay, bookedOn: PlainDate) =>
      booked
        ? booked.has(day.serviceDate)
        : accessEnd === undefined || bookedOn >= accessEnd;

    const released = settled.held.filter(({ day, bookedOn }) =>
      isReleased(day, bookedOn)
    );
    // An interrupted release claimed the day before staff moved its booking back.
    yield* Effect.forEach(
      settled.held.filter(
        ({ day, bookedOn }) =>
          day.reservationState === "cancelling" && !isReleased(day, bookedOn)
      ),
      Effect.fnUntraced(function* ({ day }) {
        yield* keepClaimedPassDay(day, yield* currentInstant);
      }),
      { discard: true }
    );

    const moveJournal = passDayMoveJournal(db);
    const attachedMoves = yield* db
      .select({
        reservationId: moveJournal.reservationId,
        targetId: moveJournal.targetReservationId,
        generation: moveJournal.generation,
        customerId: moveJournal.customerId,
        tableId: moveJournal.targetTableId,
        settledAt: moveJournal.settledAt,
      })
      .from(moveJournal)
      .innerJoin(
        workspaceReservations,
        eq(workspaceReservations.id, moveJournal.reservationId)
      )
      .where(
        and(
          eq(workspaceReservations.passId, purchase.id),
          isNotNull(moveJournal.attachedAt)
        )
      );
    const movesByTarget = new Map(
      attachedMoves.map((move) => [move.targetId, move])
    );
    const isMoveConsistent = ({ day }: Pick<HeldPassDay, "day">) => {
      const move = movesByTarget.get(day.dotyposReservationId);
      return (
        !move ||
        (move.reservationId === day.id &&
          move.generation === day.passDayHoldGeneration &&
          (move.settledAt !== null ||
            move.customerId === day.dotyposCustomerId) &&
          move.tableId === day.passDayTableId)
      );
    };

    // One write claims every day, so a later try finds all of them again.
    const now = yield* currentInstant;
    const claimedIds = new Set(
      released.length === 0
        ? []
        : (yield* db
            .update(workspaceReservations)
            .set({ reservationState: "cancelling", updatedAt: now })
            .where(or(...released.map(({ day }) => matchesPassDayAttempt(day))))
            .returning({ id: workspaceReservations.id })).map(({ id }) => id)
    );

    const cancelBooking = Effect.fnUntraced(function* (
      day: HeldPassDay["day"]
    ) {
      if (!isMoveConsistent({ day })) return false;
      yield* dotypos
        .setReservationStatusIf({
          reservationId: day.dotyposReservationId,
          status: "CANCELLED",
          check: Effect.fnUntraced(function* (live) {
            const judged = judgePassDayBooking(
              purchase,
              day,
              live,
              yield* currentInstant,
              { booked }
            );
            if (
              judged._tag !== "held" ||
              !isReleased(judged.day, judged.bookedOn)
            )
              return yield* new PassDayBookingChanged();
          }),
        })
        .pipe(
          Effect.catchIf(
            (error) =>
              error._tag === "DotyposRejected" && error.reason === "not-found",
            () => Effect.void
          )
        );
      return yield* endReleasedPassDay(
        day,
        day.dotyposReservationId,
        yield* currentInstant
      );
    });

    // Without a booking number, only the date Workspace asked for is known.
    const unattached = settled.unattached.filter((day) =>
      isReleased(day, day.serviceDate)
    );
    const observable = unattached.filter(
      ({ failureCode }) => failureCode !== ambiguousPassDayHoldCode
    );
    const checkedAt = yield* currentInstant;
    const lookup = yield* Effect.result(
      observePassDayHolds(purchase, observable, spanOf(observable))
    );
    const observed = Result.isSuccess(lookup)
      ? lookup.success.matches
      : undefined;
    // Staff may have edited one of a day's two bookings, so a day that has an
    // unedited one is looked up by its marker as well.
    const edited = yield* findMarkedPassDayBookings(
      unattached.filter(
        (day) =>
          day.passDayHoldRequestedAt &&
          (day.failureCode === ambiguousPassDayHoldCode || observed)
      )
    );
    const releaseUnattached = Effect.fnUntraced(function* (day: PassDay) {
      if (!day.passDayHoldRequestedAt)
        return yield* endReleasedPassDay(day, undefined, yield* currentInstant);
      const marked = edited.get(day.id);
      const bookings = [
        ...new Map(
          [...(observed?.get(day.id) ?? []), ...(marked ?? [])].map(
            (found) => [found.id, found] as const
          )
        ).values(),
      ];
      const booking = findBookingToRelease(day, bookings);
      if (!booking) {
        // Both are live, so staff must be told, even when one was edited.
        if (bookings.length > 1)
          yield* recordAmbiguousPassDayHolds(db, [
            {
              passId: purchase.id,
              serviceDate: day.serviceDate,
              holdGeneration: day.passDayHoldGeneration,
              holdRequestedAt: day.passDayHoldRequestedAt,
            },
          ]);
        // Both lookups answered, and neither showed a booking.
        const isMissing =
          day.failureCode !== ambiguousPassDayHoldCode &&
          marked !== undefined &&
          bookings.length === 0;
        return isMissing && isBookingNeverMade(day, checkedAt)
          ? yield* endReleasedPassDay(day, undefined, yield* currentInstant)
          : false;
      }
      // Keep the number even if the request is interrupted.
      const [claimed] = yield* db
        .update(workspaceReservations)
        .set({
          dotyposReservationId: booking.id,
          reservationState: "cancelling",
          updatedAt: yield* currentInstant,
        })
        .where(matchesPassDayAttempt(day))
        .returning({ id: workspaceReservations.id });
      if (!claimed) return false;
      return yield* cancelBooking({
        ...day,
        dotyposReservationId: booking.id,
        reservationState: "cancelling",
      });
    });

    const outcomes = yield* Effect.forEach(
      [
        ...released.map(({ day }) => ({
          day,
          release: claimedIds.has(day.id)
            ? cancelBooking({ ...day, reservationState: "cancelling" })
            : Effect.succeed(false),
        })),
        ...unattached.map((day) => ({ day, release: releaseUnattached(day) })),
      ],
      ({ day, release }) =>
        release.pipe(
          Effect.catch((cause) =>
            Effect.logWarning(
              "Unlimited pass day release needs reconciliation",
              { cause }
            ).pipe(Effect.as(false))
          ),
          Effect.map((ended) => (ended ? [] : [day.serviceDate]))
        ),
      { concurrency: 2 }
    );
    if (Result.isFailure(lookup)) return yield* lookup.failure;
    return outcomes.flat().toSorted();
  }
);

/**
 * Settles the days of a pass no administrator is changing, then releases those
 * the member no longer has. Without a change record, the day itself keeps that
 * another customer has its booking. Returns the dates still unresolved.
 */
export const releaseUnlimitedPassDays = Effect.fn("releaseUnlimitedPassDays")(
  function* (purchase: Purchase) {
    if (
      (purchase.status === "withdrawn" || purchase.status === "cancelled") &&
      !purchase.accessEndsOn
    ) {
      return yield* new UnlimitedPassHoldsUnavailable({ reason: "changed" });
    }
    const { db } = yield* WorkspaceDatabase;
    const { settled } = yield* settleUnlimitedPassDays(
      purchase,
      {},
      Effect.fnUntraced(function* ({ givenAway }) {
        if (givenAway.length === 0) return;
        yield* db
          .update(workspaceReservations)
          .set({ failureCode: givenAwayPassDayCode })
          .where(
            and(
              eq(workspaceReservations.passId, purchase.id),
              inArray(workspaceReservations.serviceDate, [...givenAway])
            )
          );
        yield* Effect.logWarning(
          "Unlimited pass day bookings belong to another customer",
          { passId: purchase.id, dates: givenAway }
        );
      })
    );
    return yield* releaseSettledPassDays(purchase, settled);
  },
  Effect.catchTag("PassDayBookingChanged", () =>
    Effect.fail(new UnlimitedPassHoldsUnavailable({ reason: "changed" }))
  )
);

/** Confirms each stable day idempotently before the entitlement is activated. */
export const confirmUnlimitedPassDays = Effect.fn("confirmUnlimitedPassDays")(
  function* (purchase: Purchase, booked?: BookedByChange) {
    const dotypos = yield* DotyposService;
    const rows = (yield* readUnlimitedPassDays(purchase.id)).filter(
      (day) => !booked || booked.has(day.serviceDate)
    );
    if (
      rows.length !== (booked?.size ?? unlimitedPassDays) ||
      (!booked && rows.some((day) => day.paymentState !== "paid"))
    ) {
      return yield* new UnlimitedPassHoldsUnavailable({ reason: "unfinished" });
    }
    yield* Effect.forEach(
      rows,
      Effect.fnUntraced(function* (row: PassDay) {
        if (
          row.reservationState === "confirmed" &&
          row.fulfillmentState === "fulfilled"
        )
          return;
        if (
          row.reservationState !== "confirming" ||
          !row.dotyposReservationId
        ) {
          return yield* new UnlimitedPassHoldsUnavailable({
            reason: "unfinished",
          });
        }
        yield* dotypos.setReservationStatusIf({
          reservationId: row.dotyposReservationId,
          status: "CONFIRMED",
          check: (live) =>
            isAttachedPassDayBooking(live, {
              reservationId: live.id,
              customerId: row.dotyposCustomerId,
            })
              ? Effect.void
              : Effect.fail(
                  new UnlimitedPassHoldsUnavailable({
                    reason: "changed",
                    blockingDates: [row.serviceDate],
                  })
                ),
        });
        yield* bookPassDay(
          { id: row.id, dotyposReservationId: row.dotyposReservationId },
          yield* currentInstant
        );
      }),
      { concurrency: 2, discard: true }
    );
  }
);
