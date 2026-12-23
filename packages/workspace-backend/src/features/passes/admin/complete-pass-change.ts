import { DotyposService } from "@deskohub/dotypos";
import { passValidityEnd } from "@deskohub/workspace-domain/features/passes/admin/pass-adjustments";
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
import {
  orders,
  passAdministrationChanges,
  passEntryClaims,
  passPurchases,
  workspaceReservations,
} from "../../../db/schema";
import { emptyPassTransferProgress } from "../../../db/schema/pass-administration-changes";
import { WorkspaceLockSections } from "../../../db/workspace-locks";
import { findPurchaseLoginEmail } from "../../account/backend/customer-account-by-email";
import { queueInitialEntryPackGift } from "../backend/entry-pack-gift";
import { pendingPassChange } from "../backend/pass-administration-pending";
import { passDayMoveJournal } from "../backend/pass-day-move-journal";
import {
  type BookedByChange,
  isEndedPassDay,
  readUnlimitedPassDays,
  type SettledPassDays,
  settleUnlimitedPassDays,
} from "../backend/settle-unlimited-pass-days";
import { syncPassUnlimitedAutoRenewalDate } from "../backend/unlimited-auto-renewal-ledger";
import {
  attemptUnlimitedPassHolds,
  confirmUnlimitedPassDays,
  releaseSettledPassDays,
  releaseUnlimitedPassDays,
} from "../backend/unlimited-pass-holds";
import { requireUnlimitedPassWindow } from "../backend/unlimited-pass-orders";
import { savePassHolder } from "./apply-pass-adjustment";
import { lockPassForChange, PassChangeRefused } from "./pass-change-records";
import { PassReservationCanceller } from "./pass-reservation-canceller";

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
    .set(status === "completed" ? { completedAt: now } : { failedAt: now })
    .where(
      and(
        eq(passAdministrationChanges.requestId, record.requestId),
        pendingPassChange
      )
    )
    .returning();
  return settled ?? record;
});

const cancelPackBookings = Effect.fn("cancelPackBookings")(function* (
  record: ChangeRecord,
  sendCancellationEmail: boolean
) {
  const { db, transaction } = yield* WorkspaceDatabase;
  const reservations = yield* PassReservationCanceller;
  const futureClaims = yield* db
    .select({ id: passEntryClaims.reservationId })
    .from(passEntryClaims)
    .where(
      and(
        eq(passEntryClaims.passId, record.passId),
        eq(passEntryClaims.status, "consumed"),
        gt(
          passEntryClaims.date,
          plainDateStringSchema.make(
            getWorkspaceDate(record.requestedAt).toString()
          )
        )
      )
    )
    .orderBy(asc(passEntryClaims.date));
  for (const { id } of futureClaims) {
    yield* reservations.cancel({
      reservationId: id,
      sendCancellationEmail,
      actor: {
        source: "admin-ui",
        administrator: {
          accountId: record.actorAccountId,
          email: record.actorAccountEmail,
        },
      },
    });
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
  return yield* transaction(finishPassChange(record, "completed"));
});

const hasUnsettledDayMoves = Effect.fn("hasUnsettledDayMoves")(function* (
  passId: Purchase["id"],
  range: DayRange
) {
  const { db } = yield* WorkspaceDatabase;
  const moveJournal = passDayMoveJournal(db);
  const [unsettledMove] = yield* db
    .select({ id: moveJournal.reservationId })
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
    .limit(1);
  return unsettledMove !== undefined;
});

type DayNotices = {
  /** Days whose booking staff gave to another customer. */
  readonly givenAway?: readonly PlainDate[];
  /** Days that hold the change up until staff check their booking. */
  readonly conflicts?: readonly PlainDate[];
};

/** Shows staff the days they should know about in the change history. */
const saveDayNotices = Effect.fn("saveDayNotices")(function* (
  record: ChangeRecord,
  { givenAway = [], conflicts }: DayNotices
) {
  const progress = record.transferProgress ?? emptyPassTransferProgress;
  if (
    givenAway.length === 0 &&
    (!conflicts || conflicts.length + progress.conflicts.length === 0)
  )
    return record;
  const { db } = yield* WorkspaceDatabase;
  const transferProgress = {
    ...progress,
    conflicts: conflicts ?? progress.conflicts,
    givenAway: [...new Set([...(progress.givenAway ?? []), ...givenAway])],
  };
  yield* db
    .update(passAdministrationChanges)
    .set({ transferProgress })
    .where(eq(passAdministrationChanges.requestId, record.requestId));
  return { ...record, transferProgress };
});

/** Releases every day booked on or after the date the member's access ends. */
const endPassDays = Effect.fn("endPassDays")(function* (
  record: ChangeRecord,
  purchase: Purchase,
  settled: SettledPassDays,
  range: DayRange
) {
  const { transaction } = yield* WorkspaceDatabase;
  if (yield* hasUnsettledDayMoves(purchase.id, range)) return record;
  const { released, missing } = yield* releaseSettledPassDays(
    purchase,
    settled
  );
  const saved = yield* saveDayNotices(record, { conflicts: missing });
  return released
    ? yield* transaction(finishPassChange(saved, "completed"))
    : saved;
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
  if (yield* hasUnsettledDayMoves(purchase.id, range)) return record;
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
      if (permanentConflict)
        yield* save({ ...progress, rollingBack: true, conflicts: [day] });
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
  if (rollback && progress.conflicts.length > 0)
    yield* save({ ...progress, conflicts: [] });
  return yield* transaction(
    Effect.gen(function* () {
      if (rollback) return yield* finishPassChange(record, "failed");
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
      return yield* finishPassChange(record, "completed");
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
  if (yield* hasUnsettledDayMoves(purchase.id, range)) return record;
  const { released, givenAway, missing } = yield* releaseUnlimitedPassDays(
    purchase,
    booked
  );
  const saved = yield* saveDayNotices(record, {
    givenAway,
    conflicts: missing,
  });
  if (!released) return saved;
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
    return shouldRelease ? yield* rollback : record;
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
    const settled = yield* settleUnlimitedPassDays(purchase, {
      booked,
      ...(change._tag === "reassign" && {
        recipientId: change.holderCustomerId,
      }),
    });
    const saved = yield* saveDayNotices(current, {
      givenAway: settled.givenAway,
    });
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
    return records.length;
  }
);
