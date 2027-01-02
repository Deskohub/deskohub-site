import {
  findReservationOrderId,
  type WorkspaceReservationId,
} from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  and,
  eq,
  gt,
  inArray,
  isNull,
  lte,
  ne,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { Context, Effect, Layer, Option } from "effect";
import { WorkspaceDatabase } from "../../../../db/database.service";
import { readNeeds, recoveryNeed } from "../../../../db/recovery-need";
import {
  paymentAttempts,
  reservationPaymentWindows,
  workspaceReservations,
} from "../../../../db/schema";
import { fioAccountPolls } from "../../../../db/schema/fio-account-polls";
import { toPaymentAttempt } from "./payment-attempt.repository";

/**
 * How long after its payment window a QR payment is still looked for. A
 * transfer sent before a weekend or holiday can book days later.
 */
const lateTransferLookback = { hours: 7 * 24 } as const;

export class QrPaymentRepository extends Context.Service<QrPaymentRepository>()(
  "@deskohub-workspace/checkout/QrPaymentRepository",
  {
    make: Effect.gen(function* () {
      const { db } = yield* WorkspaceDatabase;
      const findQrAttempt = Effect.fnUntraced(function* (
        predicate: SQL | undefined
      ) {
        const [row] = yield* db
          .select({
            window: reservationPaymentWindows,
            attempt: paymentAttempts,
          })
          .from(reservationPaymentWindows)
          .innerJoin(
            paymentAttempts,
            eq(reservationPaymentWindows.qrAttemptId, paymentAttempts.id)
          )
          .where(predicate)
          .limit(1);
        return row
          ? {
              orderId: row.window.orderId,
              attemptId: row.attempt.id,
              accountKey: row.window.accountKey,
              variableSymbol: row.attempt.providerOrderId ?? "",
              amount: toPaymentAttempt(row.attempt).amount,
              expiresAt: row.window.expiresAt,
            }
          : null;
      });

      return {
        findForReservation: Effect.fnUntraced(function* (
          id: WorkspaceReservationId
        ) {
          const orderId = findReservationOrderId(id);
          if (Option.isNone(orderId)) return null;
          return yield* findQrAttempt(
            eq(reservationPaymentWindows.orderId, orderId.value)
          );
        }),
        findByReference: (input: {
          accountKey: string;
          variableSymbol: string;
        }) =>
          findQrAttempt(
            and(
              eq(reservationPaymentWindows.accountKey, input.accountKey),
              eq(paymentAttempts.providerOrderId, input.variableSymbol)
            )
          ),
        findPaymentWindow: Effect.fnUntraced(function* (
          id: WorkspaceReservationId
        ) {
          const orderId = findReservationOrderId(id);
          if (Option.isNone(orderId)) return null;
          const [result] = yield* db
            .select()
            .from(reservationPaymentWindows)
            .where(eq(reservationPaymentWindows.orderId, orderId.value))
            .limit(1);
          return result ?? null;
        }),
        findCardAttempt: Effect.fnUntraced(function* (
          id: WorkspaceReservationId
        ) {
          const orderId = findReservationOrderId(id);
          if (Option.isNone(orderId)) return null;
          const [result] = yield* db
            .select({ attempt: paymentAttempts })
            .from(reservationPaymentWindows)
            .innerJoin(
              paymentAttempts,
              eq(reservationPaymentWindows.cardAttemptId, paymentAttempts.id)
            )
            .where(eq(reservationPaymentWindows.orderId, orderId.value))
            .limit(1);
          return result ? toPaymentAttempt(result.attempt) : null;
        }),
        /**
         * Whether an unpaid QR payment's window closed recently enough that a
         * late transfer for it may still arrive, however its order ended.
         */
        mayReceiveLateTransfer: Effect.fnUntraced(function* (
          accountKey: string
        ) {
          const [result] = yield* db
            .select({ orderId: reservationPaymentWindows.orderId })
            .from(reservationPaymentWindows)
            .innerJoin(
              paymentAttempts,
              eq(reservationPaymentWindows.qrAttemptId, paymentAttempts.id)
            )
            .where(
              and(
                eq(reservationPaymentWindows.accountKey, accountKey),
                mayStillReceiveTransfer()
              )
            )
            .limit(1);
          return result !== undefined;
        }),
        /**
         * Accounts a late transfer may still reach whose statement nobody has
         * read since `lastReadBefore`.
         */
        findAccountsAwaitingLateTransfers: Effect.fnUntraced(function* (
          lastReadBefore: Temporal.Instant
        ) {
          const rows = yield* db
            .selectDistinct({
              accountKey: reservationPaymentWindows.accountKey,
            })
            .from(reservationPaymentWindows)
            .innerJoin(
              paymentAttempts,
              eq(reservationPaymentWindows.qrAttemptId, paymentAttempts.id)
            )
            .leftJoin(
              fioAccountPolls,
              eq(
                fioAccountPolls.accountKey,
                reservationPaymentWindows.accountKey
              )
            )
            .where(
              and(
                mayStillReceiveTransfer(),
                or(
                  isNull(fioAccountPolls.readNotBefore),
                  lte(
                    fioAccountPolls.readNotBefore,
                    new Date(lastReadBefore.epochMilliseconds)
                  )
                )
              )
            );
          return rows.map(({ accountKey }) => accountKey);
        }),
        hasPayableAttempts: Effect.fnUntraced(function* (accountKey: string) {
          const [result] = yield* db
            .select({ id: workspaceReservations.id })
            .from(reservationPaymentWindows)
            .innerJoin(
              workspaceReservations,
              eq(workspaceReservations.id, reservationPaymentWindows.orderId)
            )
            .innerJoin(
              paymentAttempts,
              eq(reservationPaymentWindows.qrAttemptId, paymentAttempts.id)
            )
            .where(
              and(
                eq(reservationPaymentWindows.accountKey, accountKey),
                gt(reservationPaymentWindows.expiresAt, Temporal.Now.instant()),
                eq(workspaceReservations.reservationState, "held"),
                eq(workspaceReservations.paymentState, "pending"),
                inArray(paymentAttempts.state, ["created", "pending"])
              )
            )
            .limit(1);
          return result !== undefined;
        }),
      };
    }),
  }
) {
  static readonly Default = Layer.effect(this, this.make);
}

const mayStillReceiveTransfer = (
  now = Temporal.Now.instant(),
  includeFuture = false
) => {
  return and(
    gt(reservationPaymentWindows.expiresAt, now.subtract(lateTransferLookback)),
    includeFuture ? undefined : lte(reservationPaymentWindows.expiresAt, now),
    ne(paymentAttempts.state, "paid")
  );
};

export const lateTransferReadSpacing = { hours: 1 } as const;

export const nextLateTransfers = Effect.fn("nextLateTransfers")(function* (
  now: Temporal.Instant
) {
  const { db } = yield* WorkspaceDatabase;
  const due = sql`greatest(${reservationPaymentWindows.expiresAt}, ${fioAccountPolls.readNotBefore} + make_interval(hours => ${lateTransferReadSpacing.hours}))`;
  return yield* readNeeds(
    db
      .select(recoveryNeed(now, due, reservationPaymentWindows.expiresAt))
      .from(reservationPaymentWindows)
      .innerJoin(
        paymentAttempts,
        eq(reservationPaymentWindows.qrAttemptId, paymentAttempts.id)
      )
      .leftJoin(
        fioAccountPolls,
        eq(fioAccountPolls.accountKey, reservationPaymentWindows.accountKey)
      )
      .where(mayStillReceiveTransfer(now, true))
  );
});
