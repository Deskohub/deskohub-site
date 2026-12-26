import type { AdministrationPassWithdrawalDayType } from "@deskohub/workspace-admin-api";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import { ambiguousPassDayHoldCode } from "@deskohub/workspace-domain/features/passes/pass-day-marker";
import type { PlainDate } from "@deskohub/workspace-domain/shared/utils/temporal";
import { and, eq, isNull } from "drizzle-orm";
import { Effect } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import { type passPurchases, workspaceReservations } from "../../../db/schema";
import { passDayMoveJournal } from "../backend/pass-day-move-journal";
import {
  judgeUnlimitedPassDays,
  passAccessEnd,
  passDayBookedOn,
} from "../backend/settle-unlimited-pass-days";
import { findMarkedPassDayBookings } from "../backend/unlimited-pass-holds";

type Purchase = typeof passPurchases.$inferSelect;

/** A day whose booking is still there, why, and its dates in Dotypos. */
export type UnreleasedPassDay = {
  readonly date: PlainDate;
  readonly reason: AdministrationPassWithdrawalDayType["reason"];
  readonly bookedOn: readonly PlainDate[];
};

/** The dates whose automatic move to another table hasn't finished. */
const readMovingDates = Effect.fnUntraced(function* (passId: OrderId) {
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
        isNull(moveJournal.settledAt)
      )
    );
  return new Set(moving.flatMap(({ date }) => date ?? []));
});

/**
 * Why each day of an ended Unlimited pass still has a booking, judged from
 * Dotypos as the release judges it, without writing anything.
 */
export const readUnreleasedPassDays = Effect.fn(
  "administration.readUnreleasedPassDays"
)(function* (purchase: Purchase) {
  const accessEnd = passAccessEnd(purchase);
  const isAfterAccess = (date: PlainDate) =>
    accessEnd === undefined || date >= accessEnd;
  const { held, unattached } = yield* judgeUnlimitedPassDays(purchase);
  const moving = yield* readMovingDates(purchase.id);
  const uncancelled = unattached.filter(({ serviceDate }) =>
    isAfterAccess(serviceDate)
  );
  const doubled = yield* findMarkedPassDayBookings(
    uncancelled.filter(
      ({ failureCode }) => failureCode === ambiguousPassDayHoldCode
    )
  );
  const days = new Map<PlainDate, UnreleasedPassDay>();
  for (const { day, bookedOn } of held) {
    if (!isAfterAccess(day.serviceDate) && !isAfterAccess(bookedOn)) continue;
    days.set(day.serviceDate, {
      date: day.serviceDate,
      reason: isAfterAccess(bookedOn) ? "not-cancelled" : "moved-to-kept-day",
      bookedOn: [bookedOn],
    });
  }
  for (const day of uncancelled) {
    const askedFor =
      day.failureCode === ambiguousPassDayHoldCode
        ? "two-bookings"
        : "booking-not-found";
    days.set(day.serviceDate, {
      date: day.serviceDate,
      reason: day.passDayHoldRequestedAt ? askedFor : "not-cancelled",
      bookedOn: (doubled.get(day.id) ?? [])
        .filter(({ status }) => status !== "CANCELLED")
        .map((booking) => passDayBookedOn(day, booking))
        .toSorted(),
    });
  }
  for (const date of moving) {
    if (isAfterAccess(date))
      days.set(date, { date, reason: "desk-move", bookedOn: [] });
  }
  return [...days.values()].toSorted((a, b) => a.date.localeCompare(b.date));
});
