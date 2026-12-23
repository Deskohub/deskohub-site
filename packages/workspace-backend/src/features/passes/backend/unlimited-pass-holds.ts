import {
  type DotyposCustomerId,
  type DotyposReservation,
  DotyposService,
} from "@deskohub/dotypos";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import { passValidityEnd } from "@deskohub/workspace-domain/features/passes/admin/pass-adjustments";
import {
  ambiguousPassDayHoldCode,
  rejectedPassDayHoldCode,
} from "@deskohub/workspace-domain/features/passes/pass-day-marker";
import {
  type PassTier,
  unlimitedPassDays,
} from "@deskohub/workspace-domain/features/passes/pass-offer";
import { getCoworkReservationInterval } from "@deskohub/workspace-domain/features/reservation/cowork-reservation-time";
import { getWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import {
  currentInstant,
  type PlainDate,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { and, asc, eq, isNotNull } from "drizzle-orm";
import { Data, Effect, Array as EffectArray, Option, Result } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import {
  type passPurchases,
  type WorkspaceReservationRow,
  workspaceReservations,
} from "../../../db/schema";
import { decodeBookedStart } from "../../reservation/backend/booked-reservation";
import { hasUnlimitedPassFirstDayEnded } from "./entry-pack-settlement";
import { isAttachedPassDayBooking } from "./match-unlimited-pass-day-hold";
import { recordAmbiguousPassDayHolds } from "./pass-day-hold-ownership";
import { passDayMoveJournal } from "./pass-day-move-journal";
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

type PassDay = WorkspaceReservationRow & {
  readonly serviceDate: NonNullable<WorkspaceReservationRow["serviceDate"]>;
  readonly passDayTableId: NonNullable<
    WorkspaceReservationRow["passDayTableId"]
  >;
};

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
    .pipe(Effect.result);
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
  function* (purchase: Purchase, range?: PassDayRange) {
    const { db } = yield* WorkspaceDatabase;
    const rows = (yield* readUnlimitedPassDays(purchase.id)).filter(
      (day) =>
        !range ||
        (day.serviceDate >= range.from && day.serviceDate < range.until)
    );
    const count = range
      ? Temporal.PlainDate.from(range.from).until(range.until).days
      : unlimitedPassDays;
    if (
      rows.length !== count ||
      (!range && purchase.status !== "pending_payment")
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
      range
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
          (range &&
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
          ...(range && { singleAttempt: true }),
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
    if (!range) yield* readPayableUnlimitedHolds(purchase);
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

/** The booking of a pass day now belongs to somebody else, so it stays. */
class PassDayHeldByAnotherCustomer extends Data.TaggedError(
  "PassDayHeldByAnotherCustomer"
) {}

/** Staff moved the booking of a day being released to a date the member keeps. */
class PassDayKeptByMember extends Data.TaggedError("PassDayKeptByMember")<{
  readonly passed: boolean;
}> {}

/**
 * Releases the days booked in Dotypos on or after the date the member's access
 * ends, or only those of them stored in the range.
 */
export type PassDayRelease = {
  readonly endsOn: PlainDate;
  readonly storedIn?: PassDayRange;
};

/** Whether Workspace no longer holds the day, so nothing of it is left to release. */
export const isReleasedPassDay = ({ reservationState }: PassDay) =>
  reservationState === "cancelled" || reservationState === "hold_expired";

const checkPassDayCustomer = (row: PassDay, live: DotyposReservation) =>
  isAttachedPassDayBooking(live, {
    reservationId: live.id,
    customerId: row.dotyposCustomerId,
  })
    ? Effect.void
    : Effect.fail(new PassDayHeldByAnotherCustomer());

const checkReleasablePassDay = Effect.fnUntraced(function* (
  row: PassDay,
  live: DotyposReservation,
  endsOn: PlainDate | undefined,
  now: Temporal.Instant
) {
  yield* checkPassDayCustomer(row, live);
  const bookedOn = Option.match(decodeBookedStart(live), {
    onNone: () => row.serviceDate,
    onSome: (start) => getWorkspaceDate(start).toString(),
  });
  if (endsOn && bookedOn < endsOn)
    return yield* new PassDayKeptByMember({
      passed: bookedOn < getWorkspaceDate(now).toString(),
    });
});

/** The customer's Dotypos bookings that start once the member's access ended. */
const listBookingIdsFrom = Effect.fnUntraced(function* (
  customerId: DotyposCustomerId,
  endsOn: PlainDate
) {
  const dotypos = yield* DotyposService;
  const records = yield* dotypos.listReservations({
    customerId,
    startsAtOrAfter: Temporal.PlainDate.from(endsOn)
      .toZonedDateTime(workspaceSiteConstants.location.timeZone)
      .toInstant()
      .toString(),
  });
  return new Set(records.map(({ id }) => id));
});

/**
 * Under the pass fulfillment section, keeps uncertain POST claims allocated
 * until observed. A day whose booking staff moved to a date the member keeps
 * stays active until a later release cancels it or its date has passed.
 *
 * Returns the ids of those kept days, and the dates whose booking staff gave to
 * another customer: those stay booked and need staff.
 */
export const releaseUnlimitedPassDays = Effect.fn("releaseUnlimitedPassDays")(
  function* (purchase: Purchase, release?: PassDayRelease) {
    if (
      (purchase.status === "withdrawn" || purchase.status === "cancelled") &&
      !purchase.accessEndsOn
    ) {
      return yield* new UnlimitedPassHoldsUnavailable({ reason: "changed" });
    }
    const { db } = yield* WorkspaceDatabase;
    const dotypos = yield* DotyposService;
    const accessEndsOn = release?.endsOn ?? purchase.accessEndsOn;
    // The member keeps no date of a pass that ends before it starts.
    const endsOn =
      accessEndsOn && accessEndsOn > purchase.validFrom
        ? accessEndsOn
        : undefined;
    const storedIn = release?.storedIn;
    const held = (yield* readUnlimitedPassDays(purchase.id)).filter(
      (day) =>
        !isReleasedPassDay(day) && day.failureCode !== ambiguousPassDayHoldCode
    );
    const [firstHeld] = held;
    // Staff may have moved a day the member keeps past the end of the access.
    const bookedAfterEnd =
      endsOn && firstHeld && !storedIn
        ? yield* listBookingIdsFrom(firstHeld.dotyposCustomerId, endsOn)
        : undefined;
    const rows = held.filter((day) => {
      if (storedIn)
        return (
          day.serviceDate >= storedIn.from && day.serviceDate < storedIn.until
        );
      return (
        !endsOn ||
        day.serviceDate >= endsOn ||
        day.reservationState === "cancelling" ||
        (day.dotyposReservationId !== null &&
          bookedAfterEnd?.has(day.dotyposReservationId) === true)
      );
    });
    const unattached = rows.filter((day) => !day.dotyposReservationId);
    const lastUnattached = unattached.at(-1);
    const lookup = yield* Effect.result(
      observePassDayHolds(
        purchase,
        unattached,
        unattached[0] &&
          lastUnattached && {
            from: unattached[0].serviceDate,
            until: passValidityEnd(lastUnattached.serviceDate),
          }
      )
    );
    const provider = Result.isSuccess(lookup) ? lookup.success : undefined;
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
    const heldByOthers: PlainDate[] = [];
    const keptDayIds = new Set<PassDay["id"]>();
    yield* Effect.forEach(
      rows,
      Effect.fnUntraced(
        function* (row: PassDay) {
          const now = yield* currentInstant;
          let released: DotyposReservation | undefined;
          if (!row.dotyposReservationId && row.passDayHoldRequestedAt) {
            const observed = provider?.matches.get(row.id);
            if (observed?.length !== 1) return;
            released = observed[0];
          }
          const releasedId = row.dotyposReservationId ?? released?.id;
          if (!releasedId && row.passDayHoldRequestedAt) return;
          let attempt = row;
          let kept: PassDayKeptByMember | undefined;
          if (releasedId) {
            // Fence provider cancellation and keep the id if the request is interrupted.
            const [claimed] = yield* db
              .update(workspaceReservations)
              .set({
                dotyposReservationId: releasedId,
                reservationState: "cancelling",
                updatedAt: now,
              })
              .where(matchesPassDayAttempt(row))
              .returning({ id: workspaceReservations.id });
            if (!claimed) return;
            attempt = {
              ...row,
              dotyposReservationId: releasedId,
              reservationState: "cancelling",
            };
            const move = movesByTarget.get(releasedId);
            if (move) {
              if (
                move.reservationId !== row.id ||
                move.generation !== row.passDayHoldGeneration ||
                (!move.settledAt &&
                  move.customerId !== row.dotyposCustomerId) ||
                move.tableId !== row.passDayTableId
              )
                return yield* new UnlimitedPassHoldsUnavailable({
                  reason: "changed",
                  blockingDates: [row.serviceDate],
                });
            }
            kept = yield* dotypos
              .setReservationStatusIf({
                reservationId: releasedId,
                status: "CANCELLED",
                check: (live) => checkReleasablePassDay(row, live, endsOn, now),
              })
              .pipe(
                Effect.as(undefined),
                Effect.catchIf(
                  (error) =>
                    error._tag === "DotyposRejected" &&
                    error.reason === "not-found",
                  () => Effect.succeed(undefined)
                ),
                Effect.catchTag("PassDayKeptByMember", (keptDay) =>
                  Effect.succeed(keptDay)
                )
              );
          }
          const isCovered = endsOn && row.serviceDate < endsOn;
          if (kept && (isCovered || !kept.passed)) {
            yield* keepClaimedPassDay(attempt, now);
            keptDayIds.add(row.id);
            return;
          }
          yield* endReleasedPassDay(attempt, releasedId, now, {
            bookingPassed: kept !== undefined,
          });
        },
        (effect, row) =>
          effect.pipe(
            Effect.catchTag("PassDayHeldByAnotherCustomer", () =>
              Effect.sync(() => {
                heldByOthers.push(row.serviceDate);
              }).pipe(
                Effect.andThen(
                  Effect.logWarning(
                    "Unlimited pass day booking belongs to another customer"
                  )
                )
              )
            ),
            Effect.catch(() =>
              Effect.logWarning(
                "Unlimited pass day release needs reconciliation"
              )
            )
          )
      ),
      { concurrency: 2, discard: true }
    );
    if (Result.isFailure(lookup)) return yield* lookup.failure;
    return { heldByOthers: heldByOthers.toSorted(), keptDayIds };
  }
);

/** Confirms each stable day idempotently before the entitlement is activated. */
export const confirmUnlimitedPassDays = Effect.fn("confirmUnlimitedPassDays")(
  function* (purchase: Purchase, range?: PassDayRange) {
    const dotypos = yield* DotyposService;
    const rows = (yield* readUnlimitedPassDays(purchase.id)).filter(
      (day) =>
        !range ||
        (day.serviceDate >= range.from && day.serviceDate < range.until)
    );
    const count = range
      ? Temporal.PlainDate.from(range.from).until(range.until).days
      : unlimitedPassDays;
    if (
      rows.length !== count ||
      (!range && rows.some((day) => day.paymentState !== "paid"))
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
        yield* dotypos
          .setReservationStatusIf({
            reservationId: row.dotyposReservationId,
            status: "CONFIRMED",
            check: (live) => checkPassDayCustomer(row, live),
          })
          .pipe(
            Effect.catchTag("PassDayHeldByAnotherCustomer", () =>
              Effect.fail(
                new UnlimitedPassHoldsUnavailable({
                  reason: "changed",
                  blockingDates: [row.serviceDate],
                })
              )
            )
          );
        yield* bookPassDay(
          { id: row.id, dotyposReservationId: row.dotyposReservationId },
          yield* currentInstant
        );
      }),
      { concurrency: 2, discard: true }
    );
  }
);
