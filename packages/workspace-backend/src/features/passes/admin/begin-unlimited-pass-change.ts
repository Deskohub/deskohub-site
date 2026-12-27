import { passValidityEnd } from "@deskohub/workspace-domain/features/passes/admin/pass-adjustments";
import { getWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import { getReservationHoldExpiresAt } from "@deskohub/workspace-domain/features/reservation/reservation-hold-deadline";
import { getWorkspaceAvailabilityRange } from "@deskohub/workspace-domain/features/reservation/workspace-availability";
import {
  currentInstant,
  getPlainDatesBetween,
  plainDateStringSchema,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { and, asc, eq, inArray } from "drizzle-orm";
import { Effect } from "effect";
import {
  WorkspaceDatabase,
  WorkspaceTransaction,
} from "../../../db/database.service";
import {
  customerAccounts,
  passPurchases,
  workspaceReservations,
} from "../../../db/schema";
import { emptyPassTransferProgress } from "../../../db/schema/pass-administration-changes";
import { WorkspaceLockSections } from "../../../db/workspace-locks";
import { CurrentAdministrator } from "../../administrators/backend/current-administrator";
import { explainedFailureColumns } from "../../reservation/backend/hold-outcome";
import { getPassDesksToKeep } from "../backend/pass-desks";
import {
  endLostPassDays,
  judgeUnlimitedPassDays,
  type LostPassDates,
  readUnlimitedPassDays,
} from "../backend/settle-unlimited-pass-days";
import { cancelPassUnlimitedAutoRenewal } from "../backend/unlimited-auto-renewal-ledger";
import {
  type UnlimitedPassCapacityPlan,
  withUnlimitedPassCapacityForDates,
} from "../backend/unlimited-pass-capacity";
import {
  makeUnlimitedPassDayRows,
  readUnlimitedPassSelection,
  requireUnlimitedPassWindow,
} from "../backend/unlimited-pass-orders";
import type { PassChangeRequest } from "./pass-change";
import { hasPassSuccessor } from "./pass-change-availability";
import {
  admitNewHolder,
  insertPassChange,
  lockPassForChange,
  markPassRefund,
  PassChangeRefused,
  readPassChangeReplay,
  requireNoPendingPassChange,
} from "./pass-change-records";

type Adjustment = PassChangeRequest & {
  readonly change: Exclude<PassChangeRequest["change"], { _tag: "grant" }>;
};

const ensureActiveUnlimited = Effect.fn("ensureActiveUnlimited")(function* (
  passId: Adjustment["passId"]
) {
  const locked = yield* lockPassForChange(passId);
  const { order, purchase } = locked;
  if (
    purchase.product !== "unlimited" ||
    purchase.status !== "active" ||
    (order.paymentState !== "paid" && order.paymentState !== "complimentary")
  ) {
    return yield* new PassChangeRefused({ reason: "changed" });
  }
  return locked;
});

const requireNoPassSuccessor = Effect.fn("requireNoPassSuccessor")(function* (
  passId: Adjustment["passId"]
) {
  const { db } = yield* WorkspaceDatabase;
  if (yield* hasPassSuccessor(db, passId))
    return yield* new PassChangeRefused({ reason: "successor-present" });
});

const beginUnlimitedExtension = Effect.fn("beginUnlimitedExtension")(function* (
  input: Adjustment & {
    readonly change: Extract<Adjustment["change"], { _tag: "validity" }>;
  }
) {
  const { db, transaction } = yield* WorkspaceDatabase;
  const actor = yield* CurrentAdministrator;
  const { passId, change } = input;
  const [purchase] = yield* db
    .select()
    .from(passPurchases)
    .where(eq(passPurchases.id, passId));
  if (!purchase) return yield* new PassChangeRefused({ reason: "not-found" });
  const selection = readUnlimitedPassSelection(purchase);
  if (!selection) return yield* new PassChangeRefused({ reason: "changed" });
  const now = yield* currentInstant;
  const today = getWorkspaceDate(now).toString();
  const validUntil = passValidityEnd(change.lastDay);
  if (
    change.expectedValidUntil < today ||
    change.lastDay > getWorkspaceAvailabilityRange(today).to ||
    change.refundValue !== 0
  )
    return yield* new PassChangeRefused({ reason: "invalid-validity" });
  // A renewal takes the added days, so it would otherwise read as an overlap
  // or as missing capacity.
  yield* requireNoPassSuccessor(passId);
  // Another change may be moving these bookings, so none may be pending.
  const { held, lost, unattached } = yield* transaction(
    Effect.andThen(
      ensureActiveUnlimited(passId),
      requireNoPendingPassChange(passId)
    )
  ).pipe(
    Effect.andThen(judgeUnlimitedPassDays(purchase)),
    WorkspaceLockSections.passPurchaseFulfillment(passId)
  );
  const desks =
    selection.tier === "open-space"
      ? []
      : getPassDesksToKeep(
          [...held.map(({ day }) => day), ...unattached].toSorted((a, b) =>
            a.serviceDate.localeCompare(b.serviceDate)
          ),
          new Map(held.map(({ booking }) => [booking.id, booking]))
        );
  // A day whose booking the member kept has that booking already.
  const bookedDates = new Set<string>(held.map(({ day }) => day.serviceDate));
  const dates = getPlainDatesBetween(
    Temporal.PlainDate.from(change.expectedValidUntil),
    Temporal.PlainDate.from(change.lastDay)
  ).filter((date) => !bookedDates.has(date.toString()));
  const first = (yield* readUnlimitedPassDays(passId)).find(
    (day) => day.serviceDate === purchase.validFrom
  );
  if (!first) return yield* new PassChangeRefused({ reason: "changed" });

  const storeDays = Effect.fnUntraced(function* (
    plan: UnlimitedPassCapacityPlan,
    lostDates: LostPassDates
  ) {
    const { db } = yield* WorkspaceTransaction;
    const rows = yield* makeUnlimitedPassDayRows({
      orderId: passId,
      selection,
      buyerAccountId: purchase.buyerAccountId,
      holderCustomerId: first.dotyposCustomerId,
      days: plan.days.map(({ tableId, serviceDate }) => ({
        tableId,
        serviceDate: plainDateStringSchema.make(serviceDate.toString()),
      })),
      holdsExpireAt: getReservationHoldExpiresAt(now),
      locale: purchase.locale,
    });
    for (const row of rows) {
      const [replaced] = yield* db
        .update(workspaceReservations)
        .set({
          ...row,
          passDayHoldRequestedAt: null,
          passDayHoldGeneration: null,
          dotyposReservationId: null,
          reservationHoldExpiredAt: null,
          reservationCancelledAt: null,
          reservationCreatedAt: null,
          reservationConfirmedAt: null,
          paidAt: null,
          fulfilledAt: null,
          ...explainedFailureColumns(null),
          updatedAt: now,
        })
        .where(
          and(
            eq(workspaceReservations.id, row.id),
            inArray(workspaceReservations.reservationState, [
              "cancelled",
              "hold_expired",
            ])
          )
        )
        .returning({ id: workspaceReservations.id });
      if (replaced) continue;
      const [inserted] = yield* db
        .insert(workspaceReservations)
        .values(row)
        .onConflictDoNothing()
        .returning({ id: workspaceReservations.id });
      if (!inserted) return yield* new PassChangeRefused({ reason: "changed" });
    }
    return yield* insertPassChange(input, actor, now, "pending", {
      ...emptyPassTransferProgress,
      booked: rows.map(({ serviceDate }) => serviceDate),
      ...lostDates,
    });
  });

  const bookDays = (plan: UnlimitedPassCapacityPlan) =>
    transaction(
      Effect.gen(function* () {
        const locked = yield* ensureActiveUnlimited(passId);
        if (
          locked.purchase.validUntil !== change.expectedValidUntil ||
          locked.purchase.holderAccountId !== purchase.holderAccountId
        ) {
          return yield* new PassChangeRefused({ reason: "changed" });
        }
        yield* requireNoPendingPassChange(passId);
        // A pass that lost every booked day has no desk to keep.
        if (
          plan.pinnedDesk &&
          desks.length > 0 &&
          !desks.includes(plan.pinnedDesk.id)
        ) {
          return yield* new PassChangeRefused({ reason: "capacity" });
        }
        yield* requireUnlimitedPassWindow({
          orderId: passId,
          holderAccountId: purchase.holderAccountId,
          validFrom: purchase.validFrom,
          validUntil,
        });
        yield* requireNoPassSuccessor(passId);
        // A refused extension ends no day, so the next change still finds them.
        return yield* endLostPassDays(lost, (dates) => storeDays(plan, dates));
      })
    ).pipe(
      Effect.catchTag("PassDayBookingChanged", () =>
        Effect.fail(new PassChangeRefused({ reason: "changed" }))
      ),
      WorkspaceLockSections.passPurchaseFulfillment(passId)
    );
  if (dates.length === 0)
    return yield* bookDays({ days: [], pinnedDesk: null });
  return yield* withUnlimitedPassCapacityForDates(
    {
      selection,
      dates,
      preferredDeskIds: desks,
      lostReservationIds: new Set(
        lost.map(({ day }) => day.dotyposReservationId)
      ),
    },
    bookDays
  );
});

/** `newLoginEmail` is the address of a new holder who has no login yet. */
export const beginUnlimitedPassChange = Effect.fn("beginUnlimitedPassChange")(
  function* (input: Adjustment, newLoginEmail?: string) {
    const { passId } = input;
    const { transaction } = yield* WorkspaceDatabase;
    const actor = yield* CurrentAdministrator;
    return yield* Effect.gen(function* () {
      const replay = yield* transaction(
        readPassChangeReplay(input, actor.accountId, newLoginEmail)
      );
      if (replay) return replay;
      if (
        input.change._tag === "validity" &&
        passValidityEnd(input.change.lastDay) > input.change.expectedValidUntil
      ) {
        return yield* beginUnlimitedExtension({
          ...input,
          change: input.change,
        });
      }

      return yield* transaction(
        Effect.gen(function* () {
          const { db } = yield* WorkspaceTransaction;
          const change =
            input.change._tag === "reassign"
              ? yield* admitNewHolder(input.change, newLoginEmail)
              : input.change;
          if (change._tag === "reassign") {
            // Renewal admission for the former holder uses this same row lock.
            yield* db
              .select({ id: customerAccounts.id })
              .from(customerAccounts)
              .where(
                inArray(customerAccounts.id, [
                  change.expectedHolderAccountId,
                  change.holderAccountId,
                ])
              )
              .orderBy(asc(customerAccounts.id))
              .for("no key update");
          }
          const locked = yield* ensureActiveUnlimited(passId);
          const { purchase } = locked;
          yield* requireNoPendingPassChange(passId);
          const now = yield* currentInstant;
          const today = getWorkspaceDate(now).toString();
          if (change._tag === "reassign") {
            if (today >= purchase.validFrom)
              return yield* new PassChangeRefused({ reason: "first-use" });
            if (
              change.expectedHolderAccountId !== purchase.holderAccountId ||
              change.expectedHolderVersion !== purchase.holderVersion ||
              change.holderAccountId === purchase.holderAccountId ||
              !change.holderCustomerId
            ) {
              return yield* new PassChangeRefused({ reason: "changed" });
            }
            yield* requireUnlimitedPassWindow({
              orderId: passId,
              holderAccountId: change.holderAccountId,
              validFrom: purchase.validFrom,
              validUntil: purchase.validUntil,
            });
            yield* requireNoPassSuccessor(passId);
            return yield* insertPassChange(
              { ...input, change },
              actor,
              now,
              "pending"
            );
          }
          if (change.expectedValidUntil !== purchase.validUntil)
            return yield* new PassChangeRefused({ reason: "changed" });
          if (change._tag === "validity") {
            const validUntil = passValidityEnd(change.lastDay);
            if (
              change.lastDay < today ||
              change.lastDay < purchase.validFrom ||
              validUntil >= purchase.validUntil
            ) {
              return yield* new PassChangeRefused({
                reason: "invalid-validity",
              });
            }
            // The existing renewal access chain uses the predecessor's exclusive end.
            yield* requireUnlimitedPassWindow({
              orderId: passId,
              holderAccountId: purchase.holderAccountId,
              validFrom: purchase.validFrom,
              validUntil,
            });
            yield* requireNoPassSuccessor(passId);
            yield* markPassRefund(locked, change.refundValue, now);
            yield* db
              .update(passPurchases)
              .set({ validUntil })
              .where(eq(passPurchases.id, passId));
            // Shortening validity cannot advance a renewal charge earlier without fresh agreement (VOP §16.7).
            yield* cancelPassUnlimitedAutoRenewal(passId, now);
            return yield* insertPassChange(input, actor, now, "pending");
          }
          const tomorrow = passValidityEnd(plainDateStringSchema.make(today));
          const earliestCutoff =
            tomorrow < purchase.validFrom ? purchase.validFrom : tomorrow;
          const accessEndsOn =
            earliestCutoff > purchase.validUntil
              ? purchase.validUntil
              : earliestCutoff;
          yield* markPassRefund(locked, change.refundValue, now);
          yield* db
            .update(passPurchases)
            .set({ status: "cancelled", accessEndsOn })
            .where(eq(passPurchases.id, passId));
          yield* cancelPassUnlimitedAutoRenewal(passId, now);
          // Even on the last day, staff may have moved a booking past the end.
          return yield* insertPassChange(input, actor, now, "pending");
        })
      ).pipe(WorkspaceLockSections.passPurchaseFulfillment(passId));
    }).pipe(WorkspaceLockSections.unlimitedPassRecovery(passId));
  }
);
