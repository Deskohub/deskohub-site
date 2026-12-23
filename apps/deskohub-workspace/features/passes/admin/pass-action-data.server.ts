import "server-only";

import {
  hasPassSuccessor,
  readUnlimitedPassLatestLastDay,
} from "@deskohub/workspace-backend/features/passes/admin/pass-change-availability";
import { and, desc, eq, ne, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import {
  orders,
  passAdministrationChanges,
  passEntryClaims,
  passPurchases,
  paymentAttempts,
} from "@/db/schema";
import { AdministrationRecordNotFound } from "@/features/administrators/server/administration-request.server";
import { orderIdSchema } from "@/features/order";
import { getWorkspaceDate } from "@/features/reservation/reservation-date";
import { currencyCZK } from "@/shared/money/currencies";
import { currentInstant, plainDateStringSchema } from "@/shared/utils/temporal";
import { CoworkPassesReleaseGate } from "../backend/cowork-passes-release-gate";
import {
  getPassCancellationRefund,
  passValidityEnd,
  remainingPassRefundValue,
} from "./pass-adjustments";

/** What the pass page needs to offer the changes a pass allows, and their history. */
export const readPassActionData = Effect.fn("readPassActionData")(function* (
  passId: string
) {
  const gate = yield* CoworkPassesReleaseGate;
  if (!(yield* gate.isOpen)) return yield* new AdministrationRecordNotFound();
  const id = yield* Schema.decodeEffect(orderIdSchema)(passId).pipe(
    Effect.mapError(() => new AdministrationRecordNotFound())
  );
  const { db } = yield* WorkspaceDatabase;
  const [row, claims, audit, creditRecords] = yield* Effect.all(
    [
      db
        .select({
          pass: passPurchases,
          order: orders,
          attempt: {
            provider: paymentAttempts.provider,
            amount: paymentAttempts.amountValue,
            currency: paymentAttempts.currency,
            exponent: paymentAttempts.amountExponent,
            refunded: paymentAttempts.refundedAmountValue,
            target: paymentAttempts.refundTargetValue,
            state: paymentAttempts.refundState,
          },
        })
        .from(passPurchases)
        .innerJoin(orders, eq(orders.id, passPurchases.id))
        .leftJoin(
          paymentAttempts,
          and(
            eq(paymentAttempts.id, orders.activePaymentAttemptId),
            eq(paymentAttempts.state, "paid")
          )
        )
        .where(eq(passPurchases.id, id)),
      db
        .select({ date: passEntryClaims.date, status: passEntryClaims.status })
        .from(passEntryClaims)
        .where(
          and(
            eq(passEntryClaims.passId, id),
            ne(passEntryClaims.status, "released")
          )
        ),
      db
        .select({
          requestId: passAdministrationChanges.requestId,
          requestedAt: passAdministrationChanges.requestedAt,
          reason: passAdministrationChanges.reason,
          change: passAdministrationChanges.change,
          completedAt: passAdministrationChanges.completedAt,
          failedAt: passAdministrationChanges.failedAt,
          transferProgress: passAdministrationChanges.transferProgress,
        })
        .from(passAdministrationChanges)
        .where(eq(passAdministrationChanges.passId, id))
        .orderBy(
          desc(passAdministrationChanges.requestedAt),
          desc(passAdministrationChanges.requestId)
        )
        .limit(50),
      db
        .select({ change: passAdministrationChanges.change })
        .from(passAdministrationChanges)
        .where(
          and(
            eq(passAdministrationChanges.passId, id),
            sql`${passAdministrationChanges.change}->>'_tag' = 'validity' and (${passAdministrationChanges.change}->>'refundValue')::integer > 0`
          )
        ),
    ],
    { concurrency: "unbounded" }
  );
  const [details] = row;
  if (!details) return yield* new AdministrationRecordNotFound();
  const { pass, order, attempt } = details;
  const today = plainDateStringSchema.make(
    getWorkspaceDate(yield* currentInstant).toString()
  );
  const earliest = claims.reduce(
    (last, claim) => (claim.date > last ? claim.date : last),
    today > pass.validFrom ? today : pass.validFrom
  );
  const latest =
    pass.product === "unlimited"
      ? yield* readUnlimitedPassLatestLastDay(db, pass, today)
      : null;
  // The current last day alone is no change to offer.
  const offersLastDay =
    latest === null ||
    earliest < latest ||
    (earliest === latest && passValidityEnd(latest) !== pass.validUntil);
  const successorRefusal =
    pass.product === "unlimited" && (yield* hasPassSuccessor(db, id))
      ? ("successor-present" as const)
      : null;
  const reassignable =
    pass.status === "active" &&
    (pass.product === "unlimited"
      ? today < pass.validFrom
      : claims.length === 0 && today < pass.validUntil);
  const awaitsClaim = claims.some(({ status }) => status === "reserved");
  const captured =
    attempt && attempt.currency === "CZK" && attempt.exponent === 2
      ? attempt
      : null;
  const payable =
    captured?.provider === "nexi" && order.paymentState === "paid"
      ? captured
      : null;
  const refundLimit = payable
    ? remainingPassRefundValue(
        payable.amount,
        payable.target ?? (payable.state === "required" ? payable.amount : 0),
        payable.refunded ?? 0
      )
    : 0;
  const paid = currencyCZK(payable?.amount ?? 0);
  let rawCancellationRefund = 0;
  if (pass.product === "unlimited") {
    rawCancellationRefund = getPassCancellationRefund({
      product: "unlimited",
      paid,
      validFrom: pass.validFrom,
      today,
    });
  } else if (pass.entryCount) {
    rawCancellationRefund = getPassCancellationRefund({
      product: "entry-pack",
      paid,
      today,
      entryCount: pass.entryCount,
      unusedEntries: Math.max(
        0,
        pass.entryCount - claims.filter(({ date }) => date <= today).length
      ),
    });
  }
  const refundCredits = creditRecords.flatMap(({ change }) =>
    change._tag === "validity" && change.refundValue > 0
      ? [
          {
            from: passValidityEnd(change.lastDay),
            until: change.expectedValidUntil,
            value: change.refundValue,
          },
        ]
      : []
  );
  // What Nexi already refunded, or still owes, whoever asked for it.
  const earlierRefunds = paid.value - refundLimit;
  const recordedRefunds = refundCredits.reduce(
    (total, credit) => total + credit.value,
    0
  );
  const canAdjust =
    (pass.status === "active" ||
      (pass.product === "entry-pack" && pass.status === "depleted")) &&
    !audit.some((event) => !event.completedAt && !event.failedAt);
  return {
    audit,
    adjustment: canAdjust
      ? {
          passId: id,
          holderAccountId: pass.holderAccountId,
          holderVersion: pass.holderVersion,
          product: pass.product,
          validFrom: pass.validFrom,
          validUntil: pass.validUntil,
          validityRange: offersLastDay ? { earliest, latest } : null,
          today,
          paidValue: captured?.amount ?? null,
          complimentary: order.paymentState === "complimentary",
          refundable: payable !== null,
          refundLimit,
          refundCredits,
          unassignedRefund: Math.max(0, earlierRefunds - recordedRefunds),
          cancellationRefund: Math.max(
            0,
            rawCancellationRefund - earlierRefunds
          ),
          refusals: {
            validity: successorRefusal,
            reassign: reassignable ? successorRefusal : ("first-use" as const),
            cancel: awaitsClaim ? ("pending-claims" as const) : null,
          },
        }
      : null,
  };
});
