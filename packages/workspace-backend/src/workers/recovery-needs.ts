import { Effect } from "effect";
import { combineNeeds } from "../db/recovery-need";
import { nextStalledRecoveries } from "../features/checkout/backend/repositories/late-payment-recovery.repository";
import { nextLateTransfers } from "../features/checkout/backend/repositories/qr-payment.repository";
import { nextUnreportedPayments } from "../features/checkout/backend/repositories/unreported-payment.repository";
import { nextPassChanges } from "../features/passes/admin/complete-pass-change";
import { nextPassChangeRecords } from "../features/passes/admin/settle-pass-change-records";
import { nextPassPurchases } from "../features/passes/backend/pass-purchase-reconciliation";
import { nextDayMoves } from "../features/passes/backend/unlimited-pass-day-moves";
import { nextTableMoves } from "../features/team-table/backend/open-space-table-moves";
import { nextTeamHolds } from "../features/team-table/backend/reconcile-team-table-holds";

export const nextLatePayments = (now: Temporal.Instant) =>
  Effect.all([
    nextStalledRecoveries(now),
    nextUnreportedPayments(now),
    nextLateTransfers(now),
  ]).pipe(Effect.map(combineNeeds));

export const nextPassWork = (now: Temporal.Instant) =>
  Effect.all([
    nextPassPurchases(now),
    nextDayMoves(now),
    nextTableMoves(now),
    nextTeamHolds(now),
    nextPassChanges(now),
    nextPassChangeRecords(now),
  ]).pipe(Effect.map(combineNeeds));
