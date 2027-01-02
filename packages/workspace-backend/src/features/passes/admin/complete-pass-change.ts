import { DotyposService } from "@deskohub/dotypos";
import { passValidityEnd } from "@deskohub/workspace-domain/features/passes/admin/pass-adjustments";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { getWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import {
  currentInstant,
  getPlainDatesBetween,
  type PlainDate,
  plainDateStringSchema,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  and,
  asc,
  eq,
  gt,
  gte,
  inArray,
  isNull,
  lt,
  or,
  sql,
} from "drizzle-orm";
import { Effect, Result } from "effect";
import {
  WorkspaceDatabase,
  WorkspaceTransaction,
} from "../../../db/database.service";
import { readNeeds, recoveryNeed } from "../../../db/recovery-need";
import {
  orders,
  passAdministrationChanges,
  passEntryClaims,
  passPurchases,
  workspaceReservations,
} from "../../../db/schema";
import {
  emptyPassTransferProgress,
  type LostPassDayReason,
  type PassTransferProgress,
  type UndecidedPackBooking,
} from "../../../db/schema/pass-administration-changes";
import { WorkspaceLockSections } from "../../../db/workspace-locks";
import { findPurchaseLoginEmail } from "../../account/backend/customer-account-by-email";
import {
  findCancellationRequestedAt,
  findCancelledInTimeAnswer,
  isByEndOfDay,
  isWorkspaceCancelling,
  judgeDotyposCancellation,
  readDotyposChangedAt,
} from "../../reservation/backend/dotypos-cancellation";
import { WorkspaceReservationRepository } from "../../reservation/backend/workspace-reservation.repository";
import { queueInitialEntryPackGift } from "../backend/entry-pack-gift";
import { pendingPassChange } from "../backend/pass-administration-pending";
import { passDayMoveJournal } from "../backend/pass-day-move-journal";
import { readPassDayBookings } from "../backend/read-pass-day-bookings";
import {
  type BookedByChange,
  isEndedPassDay,
  passDayBookedOn,
  readUnlimitedPassDays,
  type SettledPassDays,
  type SettleOptions,
  settleUnlimitedPassDays,
} from "../backend/settle-unlimited-pass-days";
import { syncPassUnlimitedAutoRenewalDate } from "../backend/unlimited-auto-renewal-ledger";
import {
  attemptUnlimitedPassHolds,
  confirmUnlimitedPassDays,
  releaseSettledPassDays,
} from "../backend/unlimited-pass-holds";
import { requireUnlimitedPassWindow } from "../backend/unlimited-pass-orders";
import { savePassHolder } from "./apply-pass-adjustment";
import { lockPassForChange, PassChangeRefused } from "./pass-change-records";
import { PassReservationCanceller } from "./pass-reservation-canceller";
import { settlePassChangeRecords } from "./settle-pass-change-records";

type ChangeRecord = typeof passAdministrationChanges.$inferSelect;
type Purchase = typeof passPurchases.$inferSelect;
type DayRange = { readonly from: PlainDate; readonly until: PlainDate };

const finishPassChange = Effect.fn("finishPassChange")(function* (
  record: ChangeRecord,
  status: "completed" | "failed"
) {
  const { db } = yield* WorkspaceTransaction;
  const now = yield* currentInstant;
  const [settled] = yield* db
    .update(passAdministrationChanges)
    .set({
      ...(status === "completed" ? { completedAt: now } : { failedAt: now }),
      // Nothing is left to check, but the reasons days were lost stay.
      ...(record.transferProgress && {
        transferProgress: {
          ...record.transferProgress,
          conflicts: [],
          ...(record.transferProgress.undecided && { undecided: [] }),
        },
      }),
    })
    .where(
      and(
        eq(passAdministrationChanges.requestId, record.requestId),
        pendingPassChange
      )
    )
    .returning();
  return settled ?? record;
});

/**
 * The bookings a pack's cancellation still has to finish, by their day in
 * Dotypos, where staff may have moved them. Only bookings entered for a day
 * after the request count: staff saw those entries counted as unused. One
 * entered for an earlier day stays even when staff move it to a later one,
 * because its entry was counted as used.
 *
 * - One nobody started to cancel stays once its day has come: that visit took
 *   place or may be taking place.
 * - One whose cancellation started by the end of its day is finished, however
 *   late: its entry goes back and the customer gets the usual email. Workspace
 *   has offered no door access since the first try. If the customer came anyway,
 *   with a code from an earlier email, the visit costs them no entry.
 * - One staff cancelled in Dotypos by the end of its day counts as started.
 *   Workspace seeing it first, now, on that day is enough. After the day, the
 *   booking's last change in Dotypos decides, as in `judgeDotyposCancellation`.
 * - One staff cancelled in Dotypos later is only recorded: the entry stays used
 *   and the customer gets no email.
 * - One whose dates don't show which is left undecided. Staff answer when they
 *   cancel it in Workspace, and the change follows that answer.
 */
const readPackBookingsToFinish = Effect.fn("readPackBookingsToFinish")(
  function* (record: ChangeRecord) {
    const { db } = yield* WorkspaceDatabase;
    const reservations = yield* WorkspaceReservationRepository;
    const requestedOn = getWorkspaceDate(record.requestedAt);
    const claims = yield* db
      .select({
        id: passEntryClaims.reservationId,
        date: passEntryClaims.date,
        state: workspaceReservations.reservationState,
        bookingId: workspaceReservations.dotyposReservationId,
        cancellationSeenAt: workspaceReservations.dotyposCancellationSeenAt,
      })
      .from(passEntryClaims)
      .innerJoin(
        workspaceReservations,
        eq(workspaceReservations.id, passEntryClaims.reservationId)
      )
      .where(
        and(
          eq(passEntryClaims.passId, record.passId),
          eq(passEntryClaims.status, "consumed"),
          gt(
            passEntryClaims.date,
            plainDateStringSchema.make(requestedOn.toString())
          )
        )
      )
      .orderBy(asc(passEntryClaims.date));
    const bookings = yield* readPassDayBookings(
      claims.flatMap(({ bookingId }) => bookingId ?? []),
      { retried: true }
    );
    const now = yield* currentInstant;
    const today = getWorkspaceDate(now);
    const toCancel: {
      readonly id: WorkspaceReservationId;
      readonly day: PlainDate;
      readonly returnsEntry: boolean;
    }[] = [];
    const undecided: UndecidedPackBooking[] = [];
    for (const { id, date, state, bookingId, cancellationSeenAt } of claims) {
      const booking = bookingId ? bookings.get(bookingId) : undefined;
      const day = booking
        ? passDayBookedOn({ serviceDate: date }, booking)
        : date;
      const bookedDay = Temporal.PlainDate.from(day);
      const isCancelledInDotypos = booking?.status === "CANCELLED";
      const changedAt = booking && readDotyposChangedAt(booking);
      const seenAt =
        booking && (isCancelledInDotypos || cancellationSeenAt)
          ? yield* reservations.recordDotyposCancellation({
              id,
              cancelled: isCancelledInDotypos,
              // Cancelled by its last change, which a later edit would hide.
              seenAt:
                changedAt && Temporal.Instant.compare(changedAt, now) < 0
                  ? changedAt
                  : now,
            })
          : null;
      const isWorkspaceCancelled = state === "cancelled";
      const startedAt =
        isWorkspaceCancelling(state) || isWorkspaceCancelled
          ? ((yield* findCancellationRequestedAt(db, id)) ?? record.requestedAt)
          : null;
      const answer = isWorkspaceCancelled
        ? yield* findCancelledInTimeAnswer(db, id)
        : null;
      if (answer === false) continue;
      if (
        answer ||
        Temporal.PlainDate.compare(bookedDay, today) > 0 ||
        (startedAt && isByEndOfDay(startedAt, bookedDay))
      ) {
        toCancel.push({ id, day, returnsEntry: true });
        continue;
      }
      if (!isCancelledInDotypos) continue;
      // Without a sighting, Workspace asked for this cancellation itself, late.
      const verdict = seenAt
        ? judgeDotyposCancellation({ bookedDay, changedAt, seenAt })
        : "late";
      if (verdict === "in-time") toCancel.push({ id, day, returnsEntry: true });
      else if (isWorkspaceCancelled) continue;
      else if (verdict === "late")
        toCancel.push({ id, day, returnsEntry: false });
      else undecided.push({ reservationId: id, day });
    }
    return { toCancel, undecided };
  }
);

/** Cancels the pack's bookings its cancellation covers and releases their entries. */
const cancelPackBookings = Effect.fn("cancelPackBookings")(function* (
  record: ChangeRecord,
  sendCancellationEmail: boolean
) {
  const { db, transaction } = yield* WorkspaceDatabase;
  const reservations = yield* PassReservationCanceller;
  const uncancelled: PlainDate[] = [];
  // A cancelled pack takes no entry back, so the change releases each itself.
  const { toCancel, undecided } = yield* readPackBookingsToFinish(record);
  for (const { id, day, returnsEntry } of toCancel) {
    const outcome = yield* Effect.result(
      reservations.cancel({
        reservationId: id,
        sendCancellationEmail: sendCancellationEmail && returnsEntry,
        actor: {
          source: "admin-ui",
          administrator: {
            accountId: record.actorAccountId,
            email: record.actorAccountEmail,
          },
        },
      })
    );
    // One booking that can't be cancelled yet must not keep the others.
    if (Result.isFailure(outcome)) {
      uncancelled.push(day);
      continue;
    }
    if (!returnsEntry) continue;
    yield* db
      .update(passEntryClaims)
      .set({ status: "released" })
      .where(
        and(
          eq(passEntryClaims.reservationId, id),
          eq(passEntryClaims.status, "consumed")
        )
      );
  }
  if (uncancelled.length + undecided.length > 0)
    return yield* saveProgress(record, { conflicts: uncancelled, undecided });
  return yield* transaction(finishPassChange(record, "completed"));
});

/** The dates of days whose automatic move to another table is unfinished. */
const readMovingDates = Effect.fn("readMovingDates")(function* (
  passId: Purchase["id"],
  range: DayRange
) {
  const { db } = yield* WorkspaceDatabase;
  const moveJournal = passDayMoveJournal(db);
  const moving = yield* db
    .select({ date: workspaceReservations.serviceDate })
    .from(moveJournal)
    .innerJoin(
      workspaceReservations,
      eq(workspaceReservations.id, moveJournal.reservationId)
    )
    .where(
      and(
        eq(workspaceReservations.passId, passId),
        gte(workspaceReservations.serviceDate, range.from),
        lt(workspaceReservations.serviceDate, range.until),
        isNull(moveJournal.settledAt)
      )
    )
    .orderBy(asc(workspaceReservations.serviceDate));
  return moving.flatMap(({ date }) => date ?? []);
});

const saveProgress = Effect.fn("saveProgress")(function* (
  record: ChangeRecord,
  changes: Partial<PassTransferProgress>
) {
  const { db } = yield* WorkspaceDatabase;
  const transferProgress = {
    ...(record.transferProgress ?? emptyPassTransferProgress),
    ...changes,
  };
  yield* db
    .update(passAdministrationChanges)
    .set({ transferProgress })
    .where(eq(passAdministrationChanges.requestId, record.requestId));
  return { ...record, transferProgress };
});

/** Shows staff which days hold the change up, until a later try resolves them. */
const saveUnresolvedDays = (
  record: ChangeRecord,
  conflicts: readonly PlainDate[]
) =>
  conflicts.length + (record.transferProgress?.conflicts.length ?? 0) === 0
    ? Effect.succeed(record)
    : saveProgress(record, { conflicts });

/** Settles the days, and shows staff in the change history why any were lost. */
const settleChangedPassDays = Effect.fn("settleChangedPassDays")(function* (
  record: ChangeRecord,
  purchase: Purchase,
  options: SettleOptions
) {
  const { settled, recorded } = yield* settleUnlimitedPassDays(
    purchase,
    options,
    (dates) => {
      const add = (reason: LostPassDayReason) => [
        ...new Set([
          ...(record.transferProgress?.[reason] ?? []),
          ...dates[reason],
        ]),
      ];
      return Object.values(dates).every(({ length }) => length === 0)
        ? Effect.succeed(record)
        : saveProgress(record, {
            givenAway: add("givenAway"),
            cancelled: add("cancelled"),
            passed: add("passed"),
          });
    }
  );
  return { settled, record: recorded };
});

/** Releases every day booked on or after the date the member's access ends. */
const endPassDays = Effect.fn("endPassDays")(function* (
  record: ChangeRecord,
  purchase: Purchase,
  settled: SettledPassDays,
  range: DayRange
) {
  const { transaction } = yield* WorkspaceDatabase;
  const moving = yield* readMovingDates(purchase.id, range);
  if (moving.length > 0) return yield* saveUnresolvedDays(record, moving);
  const unresolved = yield* releaseSettledPassDays(purchase, settled);
  return unresolved.length > 0
    ? yield* saveUnresolvedDays(record, unresolved)
    : yield* transaction(finishPassChange(record, "completed"));
});

const transferPassDays = Effect.fn("transferPassDays")(function* (
  record: ChangeRecord,
  purchase: Purchase,
  settled: SettledPassDays,
  change: Extract<ChangeRecord["change"], { _tag: "reassign" }>
) {
  const { db, transaction } = yield* WorkspaceDatabase;
  const dotypos = yield* DotyposService;
  const newCustomerId = change.holderCustomerId;
  if (
    !newCustomerId ||
    purchase.holderAccountId !== change.expectedHolderAccountId ||
    purchase.holderVersion !== change.expectedHolderVersion
  ) {
    return yield* new PassChangeRefused({ reason: "changed" });
  }
  const range = { from: purchase.validFrom, until: purchase.validUntil };
  const moving = yield* readMovingDates(purchase.id, range);
  if (moving.length > 0) return yield* saveUnresolvedDays(record, moving);
  const now = yield* currentInstant;
  const initial = record.transferProgress ?? emptyPassTransferProgress;
  let progress = initial;
  const rollback =
    initial.rollingBack ||
    purchase.status !== "active" ||
    getWorkspaceDate(now).toString() >= purchase.validFrom ||
    settled.unattached.length > 0 ||
    settled.held.some(({ day }) => day.reservationState !== "confirmed") ||
    !(yield* findPurchaseLoginEmail(change.holderAccountId));
  const save = Effect.fnUntraced(function* (
    next: NonNullable<ChangeRecord["transferProgress"]>
  ) {
    yield* db
      .update(passAdministrationChanges)
      .set({ transferProgress: next })
      .where(
        and(
          eq(passAdministrationChanges.requestId, record.requestId),
          pendingPassChange
        )
      );
    progress = next;
  });
  if (rollback && !initial.rollingBack)
    yield* save({ ...initial, rollingBack: true });
  if (rollback) {
    // Nothing is left to give back for a day that ended, or whose booking the
    // former holder still has but Dotypos would refuse to reassign.
    const recoverable = new Set(
      settled.held.flatMap(({ day, booking }) =>
        booking.status === "CONFIRMED" || booking._customerId === newCustomerId
          ? [day.serviceDate]
          : []
      )
    );
    yield* save({
      ...progress,
      attempted: progress.attempted.filter((date) => recoverable.has(date)),
    });
  }
  const conflicts: PlainDate[] = [];
  for (const { day: row } of settled.held) {
    const day = row.serviceDate;
    if (
      rollback
        ? !progress.attempted.includes(day)
        : progress.transferred.includes(day)
    )
      continue;
    if (!rollback && !progress.attempted.includes(day)) {
      yield* save({ ...progress, attempted: [...progress.attempted, day] });
    }
    const outcome = yield* Effect.result(
      dotypos.reassignReservationCustomerIfMatches({
        reservationId: row.dotyposReservationId,
        expectedCustomerId: rollback ? newCustomerId : row.dotyposCustomerId,
        customerId: rollback ? row.dotyposCustomerId : newCustomerId,
      })
    );
    if (Result.isFailure(outcome)) {
      if (rollback) {
        conflicts.push(day);
        continue;
      }
      const permanentConflict =
        outcome.failure._tag === "DotyposVersionConflict" ||
        (outcome.failure._tag === "DotyposRejected" &&
          (outcome.failure.reason === "not-found" ||
            outcome.failure.reason === "invalid-request"));
      yield* save({
        ...progress,
        rollingBack: permanentConflict,
        conflicts: [day],
      });
      return record;
    }
    yield* save(
      rollback
        ? {
            ...progress,
            attempted: progress.attempted.filter((date) => date !== day),
            transferred: progress.transferred.filter((date) => date !== day),
          }
        : { ...progress, transferred: [...progress.transferred, day] }
    );
  }
  if (rollback && progress.attempted.length > 0) {
    yield* save({
      ...progress,
      conflicts: [...new Set([...conflicts, ...progress.attempted])],
    });
    return record;
  }
  const latestRecord = { ...record, transferProgress: progress };
  return yield* transaction(
    Effect.gen(function* () {
      if (rollback) return yield* finishPassChange(latestRecord, "failed");
      const finalizedAt = yield* currentInstant;
      // Reconciliation reverses the provider changes if midnight passed while transferring.
      if (getWorkspaceDate(finalizedAt).toString() >= purchase.validFrom)
        return record;
      const { purchase: latest } = yield* lockPassForChange(record.passId);
      if (
        latest.status !== "active" ||
        latest.holderAccountId !== change.expectedHolderAccountId ||
        latest.holderVersion !== change.expectedHolderVersion
      ) {
        return yield* new PassChangeRefused({ reason: "changed" });
      }
      yield* requireUnlimitedPassWindow({
        orderId: record.passId,
        holderAccountId: change.holderAccountId,
        validFrom: latest.validFrom,
        validUntil: latest.validUntil,
      });
      yield* db
        .update(workspaceReservations)
        .set({ dotyposCustomerId: newCustomerId, updatedAt: finalizedAt })
        .where(
          and(
            eq(workspaceReservations.passId, purchase.id),
            // The pass's own dates are the new holder's even without a booking.
            or(
              eq(workspaceReservations.reservationState, "confirmed"),
              lt(workspaceReservations.serviceDate, purchase.validUntil)
            )
          )
        );
      yield* savePassHolder(latest, change.holderAccountId, finalizedAt);
      return yield* finishPassChange(latestRecord, "completed");
    })
  ).pipe(
    // The pass or its new holder changed meanwhile, so the next try gives the
    // days back instead of asking again for what was refused.
    Effect.catchTags({
      UnlimitedPassAdmissionError: () =>
        saveProgress(latestRecord, { rollingBack: true }),
      PassChangeRefused: () =>
        saveProgress(latestRecord, { rollingBack: true }),
    })
  );
});

const rollbackPassChangeHolds = Effect.fn("rollbackPassChangeHolds")(function* (
  record: ChangeRecord,
  purchase: Purchase,
  range: DayRange,
  booked: BookedByChange,
  grant: boolean
) {
  const { db, transaction } = yield* WorkspaceDatabase;
  const now = yield* currentInstant;
  // Persist the decision before cancelling a provider booking. A retry must
  // keep releasing the selected days even if the original refusal clears.
  if (!record.holdRollbackAt) {
    yield* db
      .update(passAdministrationChanges)
      .set({ holdRollbackAt: now })
      .where(eq(passAdministrationChanges.requestId, record.requestId));
  }
  const moving = yield* readMovingDates(purchase.id, range);
  if (moving.length > 0) return yield* saveUnresolvedDays(record, moving);
  // The change may have booked days since it started, so settle again.
  const { settled, record: saved } = yield* settleChangedPassDays(
    record,
    purchase,
    { booked }
  );
  const unresolved = yield* releaseSettledPassDays(purchase, settled, booked);
  if (unresolved.length > 0)
    return yield* saveUnresolvedDays(saved, unresolved);
  return yield* transaction(
    Effect.gen(function* () {
      if (grant) {
        yield* db
          .update(passPurchases)
          .set({ status: "void" })
          .where(eq(passPurchases.id, record.passId));
        yield* db
          .update(orders)
          .set({
            fulfillmentState: "failed",
            fulfillmentFailedAt: now,
            fulfillmentFailureCode: "admin_pass_days_unavailable",
            updatedAt: now,
          })
          .where(eq(orders.id, record.passId));
      }
      return yield* finishPassChange(saved, "failed");
    })
  );
});

const datesIn = ({ from, until }: DayRange) =>
  getPlainDatesBetween(
    Temporal.PlainDate.from(from),
    Temporal.PlainDate.from(until).subtract({ days: 1 })
  ).map((date) => plainDateStringSchema.make(date.toString()));

const confirmPassChangeDays = Effect.fn("confirmPassChangeDays")(function* (
  record: ChangeRecord,
  purchase: Purchase,
  settled: SettledPassDays,
  range: DayRange,
  booked: BookedByChange,
  paidAt: Temporal.Instant | null,
  grant: boolean
) {
  const { db, transaction } = yield* WorkspaceDatabase;
  const rollback = rollbackPassChangeHolds(
    record,
    purchase,
    range,
    booked,
    grant
  );
  const today = getWorkspaceDate(yield* currentInstant).toString();
  const bookedOn = new Map(
    settled.held.map((held) => [held.day.serviceDate, held.bookedOn])
  );
  // Staff cancelled or moved away a booking this change relies on, so that date
  // would have no seat.
  const isDayLost = datesIn(range).some((date) => {
    const heldOn = bookedOn.get(date);
    return heldOn === undefined
      ? !booked.has(date)
      : heldOn < today && date >= today;
  });
  if (record.holdRollbackAt || isDayLost) return yield* rollback;
  const failure = yield* attemptUnlimitedPassHolds(purchase, booked);
  const confirmed = failure
    ? false
    : yield* Effect.gen(function* () {
        yield* db
          .update(workspaceReservations)
          .set({
            reservationState: "confirming",
            fulfillmentState: "processing",
            ...(paidAt && { paidAt, paymentState: "paid" as const }),
            updatedAt: yield* currentInstant,
          })
          .where(
            and(
              eq(workspaceReservations.passId, record.passId),
              inArray(workspaceReservations.serviceDate, [...booked]),
              eq(workspaceReservations.reservationState, "held")
            )
          );
        return Result.isSuccess(
          yield* Effect.result(confirmUnlimitedPassDays(purchase, booked))
        );
      });
  if (!confirmed) {
    const now = yield* currentInstant;
    const days = (yield* readUnlimitedPassDays(purchase.id)).filter(
      ({ serviceDate }) => booked.has(serviceDate)
    );
    const shouldRelease = days.some(
      (day) =>
        isEndedPassDay(day) ||
        (day.reservationState !== "confirmed" &&
          day.reservationHoldExpiresAt &&
          Temporal.Instant.compare(now, day.reservationHoldExpiresAt) >= 0)
    );
    if (shouldRelease) return yield* rollback;
    // Workspace asked for these bookings but cannot tell which they are.
    return yield* saveUnresolvedDays(
      record,
      days.flatMap((day) =>
        day.passDayHoldRequestedAt && !day.dotyposReservationId
          ? [day.serviceDate]
          : []
      )
    );
  }
  return yield* transaction(
    Effect.gen(function* () {
      const { purchase: latest } = yield* lockPassForChange(record.passId);
      if (latest.status !== (grant ? "pending_payment" : "active")) {
        return yield* new PassChangeRefused({ reason: "changed" });
      }
      yield* requireUnlimitedPassWindow({
        orderId: record.passId,
        holderAccountId: latest.holderAccountId,
        validFrom: latest.validFrom,
        validUntil: range.until,
      });
      const now = yield* currentInstant;
      if (grant) {
        const [active] = yield* db
          .update(passPurchases)
          .set({
            status: "active",
            giftIssuedAt:
              latest.buyerAccountId === latest.holderAccountId ? null : now,
          })
          .where(eq(passPurchases.id, record.passId))
          .returning();
        yield* db
          .update(orders)
          .set({
            fulfillmentState: "fulfilled",
            fulfilledAt: now,
            updatedAt: now,
          })
          .where(eq(orders.id, record.passId));
        if (active) yield* queueInitialEntryPackGift(active, now);
      } else {
        yield* db
          .update(passPurchases)
          .set({ validUntil: range.until })
          .where(eq(passPurchases.id, record.passId));
        yield* syncPassUnlimitedAutoRenewalDate(record.passId, range.until);
      }
      return yield* finishPassChange(record, "completed");
    })
  ).pipe(
    // The pass changed meanwhile, so these days can no longer join it.
    Effect.catchTags({
      UnlimitedPassAdmissionError: () => rollback,
      PassChangeRefused: () => rollback,
    })
  );
});

/** The dates a grant or an extension adds; none for any other change. */
const readBookedRange = (
  change: ChangeRecord["change"],
  purchase: Purchase
): DayRange | undefined => {
  if (change._tag === "grant")
    return { from: purchase.validFrom, until: purchase.validUntil };
  if (change._tag !== "validity") return undefined;
  const until = passValidityEnd(change.lastDay);
  return until > change.expectedValidUntil
    ? { from: change.expectedValidUntil, until }
    : undefined;
};

export const completePassChange = Effect.fn("completePassChange")(function* (
  record: ChangeRecord
) {
  const { db } = yield* WorkspaceDatabase;
  return yield* Effect.gen(function* () {
    const [current] = yield* db
      .select()
      .from(passAdministrationChanges)
      .where(eq(passAdministrationChanges.requestId, record.requestId));
    if (!current || current.completedAt || current.failedAt)
      return current ?? record;
    const [pass] = yield* db
      .select({ purchase: passPurchases, paidAt: orders.paidAt })
      .from(passPurchases)
      .innerJoin(orders, eq(orders.id, passPurchases.id))
      .where(eq(passPurchases.id, current.passId));
    if (!pass) return yield* new PassChangeRefused({ reason: "not-found" });
    yield* db
      .update(passAdministrationChanges)
      .set({ lastAttemptAt: yield* currentInstant })
      .where(eq(passAdministrationChanges.requestId, record.requestId));
    const { purchase, paidAt } = pass;
    const { change } = current;
    if (change._tag === "cancel") {
      if (purchase.product === "entry-pack") {
        return yield* cancelPackBookings(current, change.sendCancellationEmail);
      }
      if (!purchase.accessEndsOn)
        return yield* new PassChangeRefused({ reason: "changed" });
    }
    const booking = readBookedRange(change, purchase);
    const booked = booking
      ? new Set(current.transferProgress?.booked ?? datesIn(booking))
      : undefined;
    const { settled, record: saved } = yield* settleChangedPassDays(
      current,
      purchase,
      {
        booked,
        ...(change._tag === "reassign" && {
          recipientId: change.holderCustomerId,
        }),
      }
    );
    if (booking && booked) {
      const grant = change._tag === "grant";
      return yield* confirmPassChangeDays(
        saved,
        purchase,
        settled,
        booking,
        booked,
        grant ? null : paidAt,
        grant
      );
    }
    switch (change._tag) {
      case "cancel":
        return yield* endPassDays(saved, purchase, settled, {
          from: purchase.accessEndsOn ?? purchase.validUntil,
          until: purchase.validUntil,
        });
      case "validity":
        return yield* endPassDays(saved, purchase, settled, {
          from: passValidityEnd(change.lastDay),
          until: change.expectedValidUntil,
        });
      case "reassign":
        return yield* transferPassDays(saved, purchase, settled, change);
      case "grant":
        return saved;
    }
  }).pipe(
    WorkspaceLockSections.passPurchaseFulfillment(record.passId),
    WorkspaceLockSections.unlimitedPassRecovery(record.passId)
  );
});

export const reconcilePassChanges = Effect.fn("reconcilePassChanges")(
  function* (limit: number) {
    const { db } = yield* WorkspaceDatabase;
    const records = yield* db
      .select()
      .from(passAdministrationChanges)
      .where(pendingPassChange)
      .orderBy(
        asc(
          sql`coalesce(${passAdministrationChanges.lastAttemptAt}, ${passAdministrationChanges.requestedAt})`
        )
      )
      .limit(limit);
    for (const record of records) {
      yield* completePassChange(record).pipe(
        Effect.timeout("75 seconds"),
        Effect.catch(() =>
          Effect.logWarning("Pass administration change needs reconciliation", {
            passId: record.passId,
          })
        )
      );
    }
    yield* settlePassChangeRecords().pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Pass change outcomes were not recorded", {
          failureTag: cause._tag,
        })
      )
    );
    return records.length;
  }
);

export const nextPassChanges = Effect.fn("nextPassChanges")(function* (
  now: Temporal.Instant
) {
  const { db } = yield* WorkspaceDatabase;
  return yield* readNeeds(
    db
      .select(
        recoveryNeed(
          now,
          passAdministrationChanges.requestedAt,
          passAdministrationChanges.requestedAt
        )
      )
      .from(passAdministrationChanges)
      .where(pendingPassChange)
  );
});
