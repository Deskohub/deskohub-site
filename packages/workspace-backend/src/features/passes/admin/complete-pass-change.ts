import { DotyposService } from "@deskohub/dotypos";
import { passValidityEnd } from "@deskohub/workspace-domain/features/passes/admin/pass-adjustments";
import { getWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import {
  currentInstant,
  type PlainDate,
  plainDateStringSchema,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { and, asc, eq, gt, gte, isNull, lt, sql } from "drizzle-orm";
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
import { WorkspaceLockSections } from "../../../db/workspace-locks";
import { findPurchaseLoginEmail } from "../../account/backend/customer-account-by-email";
import { queueInitialEntryPackGift } from "../backend/entry-pack-gift";
import { pendingPassChange } from "../backend/pass-administration-pending";
import { passDayMoveJournal } from "../backend/pass-day-move-journal";
import { syncPassUnlimitedAutoRenewalDate } from "../backend/unlimited-auto-renewal-ledger";
import {
  attemptUnlimitedPassHolds,
  confirmUnlimitedPassDays,
  isReleasedPassDay,
  type PassDayRelease,
  readUnlimitedPassDays,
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

/** Shows staff which days' bookings they must check in Dotypos. */
const saveBookingConflicts = Effect.fn("saveBookingConflicts")(function* (
  record: ChangeRecord,
  conflicts: readonly PlainDate[]
) {
  if (!record.transferProgress && conflicts.length === 0) return;
  const { db } = yield* WorkspaceDatabase;
  yield* db
    .update(passAdministrationChanges)
    .set({
      transferProgress: {
        rollingBack: false,
        attempted: [],
        transferred: [],
        conflicts,
      },
    })
    .where(eq(passAdministrationChanges.requestId, record.requestId));
});

const releasePassChangeDays = Effect.fn("releasePassChangeDays")(function* (
  record: ChangeRecord,
  purchase: Purchase,
  range: DayRange,
  release: PassDayRelease
) {
  if (yield* hasUnsettledDayMoves(purchase.id, range)) return false;
  const { heldByOthers, keptDayIds } = yield* releaseUnlimitedPassDays(
    purchase,
    release
  );
  yield* saveBookingConflicts(record, heldByOthers);
  const rows = yield* readUnlimitedPassDays(purchase.id);
  return rows.every(
    (row) =>
      isReleasedPassDay(row) ||
      keptDayIds.has(row.id) ||
      (row.reservationState !== "cancelling" &&
        (row.serviceDate < range.from || row.serviceDate >= range.until))
  );
});

/** Releases every day booked on or after the date the member's access ends. */
const endPassDays = (
  record: ChangeRecord,
  purchase: Purchase,
  endsOn: PlainDate,
  until: PlainDate
) =>
  releasePassChangeDays(record, purchase, { from: endsOn, until }, { endsOn });

const transferPassDays = Effect.fn("transferPassDays")(function* (
  record: ChangeRecord,
  purchase: Purchase,
  change: Extract<ChangeRecord["change"], { _tag: "reassign" }>
) {
  const { db, transaction } = yield* WorkspaceDatabase;
  const dotypos = yield* DotyposService;
  const newCustomerId = change.holderCustomerId;
  if (
    !newCustomerId ||
    purchase.holderAccountId !== change.expectedHolderAccountId ||
    purchase.holderVersion !== change.expectedHolderVersion ||
    purchase.status !== "active"
  ) {
    return yield* new PassChangeRefused({ reason: "changed" });
  }
  const range = { from: purchase.validFrom, until: purchase.validUntil };
  if (yield* hasUnsettledDayMoves(purchase.id, range)) return record;
  const now = yield* currentInstant;
  const initial = record.transferProgress ?? {
    rollingBack: false,
    attempted: [],
    transferred: [],
    conflicts: [],
  };
  let progress = initial;
  const rollback =
    initial.rollingBack ||
    getWorkspaceDate(now).toString() >= purchase.validFrom ||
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
  const isCovered = ({ serviceDate }: { readonly serviceDate: PlainDate }) =>
    serviceDate >= purchase.validFrom && serviceDate < purchase.validUntil;
  // A day the pass no longer covers can still be booked on a date the member keeps.
  const days = (yield* readUnlimitedPassDays(purchase.id)).filter(
    (day) => isCovered(day) || !isReleasedPassDay(day)
  );
  const expectedDays = Temporal.PlainDate.from(purchase.validFrom).until(
    purchase.validUntil
  ).days;
  if (!rollback && days.filter(isCovered).length !== expectedDays)
    return yield* new PassChangeRefused({ reason: "changed" });
  const conflicts: PlainDate[] = [];
  for (const row of days) {
    const day = row.serviceDate;
    if (
      rollback
        ? !progress.attempted.includes(day)
        : progress.transferred.includes(day)
    )
      continue;
    if (row.reservationState !== "confirmed" || !row.dotyposReservationId) {
      if (!rollback) return yield* new PassChangeRefused({ reason: "changed" });
      conflicts.push(day);
      continue;
    }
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
            eq(workspaceReservations.reservationState, "confirmed")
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
  // An extension can cover a day whose booking the member already kept.
  const released = yield* releasePassChangeDays(record, purchase, range, {
    endsOn: range.from,
    storedIn: range,
  });
  if (!released) return record;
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
      return yield* finishPassChange(record, "failed");
    })
  );
});

const confirmPassChangeDays = Effect.fn("confirmPassChangeDays")(function* (
  record: ChangeRecord,
  purchase: Purchase,
  range: DayRange,
  paidAt: Temporal.Instant | null,
  grant: boolean
) {
  const { db, transaction } = yield* WorkspaceDatabase;
  if (record.holdRollbackAt) {
    return yield* rollbackPassChangeHolds(record, purchase, range, grant);
  }
  const failure = yield* attemptUnlimitedPassHolds(purchase, range);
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
              gte(workspaceReservations.serviceDate, range.from),
              lt(workspaceReservations.serviceDate, range.until),
              eq(workspaceReservations.reservationState, "held")
            )
          );
        return Result.isSuccess(
          yield* Effect.result(confirmUnlimitedPassDays(purchase, range))
        );
      });
  if (!confirmed) {
    const now = yield* currentInstant;
    const days = (yield* readUnlimitedPassDays(purchase.id)).filter(
      ({ serviceDate }) =>
        serviceDate >= range.from && serviceDate < range.until
    );
    const shouldRelease = days.some(
      (day) =>
        day.reservationState === "hold_expired" ||
        (day.reservationState !== "confirmed" &&
          day.reservationHoldExpiresAt &&
          Temporal.Instant.compare(now, day.reservationHoldExpiresAt) >= 0)
    );
    return shouldRelease
      ? yield* rollbackPassChangeHolds(record, purchase, range, grant)
      : record;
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
    Effect.catchTag("UnlimitedPassAdmissionError", () =>
      rollbackPassChangeHolds(record, purchase, range, grant)
    )
  );
});

export const completePassChange = Effect.fn("completePassChange")(function* (
  record: ChangeRecord
) {
  const { db, transaction } = yield* WorkspaceDatabase;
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
    switch (change._tag) {
      case "cancel": {
        if (purchase.product === "entry-pack") {
          return yield* cancelPackBookings(
            current,
            change.sendCancellationEmail
          );
        }
        if (!purchase.accessEndsOn)
          return yield* new PassChangeRefused({ reason: "changed" });
        if (
          yield* endPassDays(
            current,
            purchase,
            purchase.accessEndsOn,
            purchase.validUntil
          )
        ) {
          return yield* transaction(finishPassChange(current, "completed"));
        }
        return current;
      }
      case "grant":
        return yield* confirmPassChangeDays(
          current,
          purchase,
          { from: purchase.validFrom, until: purchase.validUntil },
          null,
          true
        );
      case "validity": {
        const end = passValidityEnd(change.lastDay);
        if (end > change.expectedValidUntil) {
          return yield* confirmPassChangeDays(
            current,
            purchase,
            { from: change.expectedValidUntil, until: end },
            paidAt,
            false
          );
        }
        if (
          yield* endPassDays(current, purchase, end, change.expectedValidUntil)
        ) {
          return yield* transaction(finishPassChange(current, "completed"));
        }
        return current;
      }
      case "reassign":
        return yield* transferPassDays(current, purchase, change);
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
