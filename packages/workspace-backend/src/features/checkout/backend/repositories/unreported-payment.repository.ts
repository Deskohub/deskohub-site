import type { PaymentAttemptId } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import type { PaymentProvider } from "@deskohub/workspace-domain/features/checkout/payment-provider";
import {
  and,
  asc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  or,
  sql,
} from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Context, Effect, Layer } from "effect";
import type { SqlError } from "effect/sql";
import { WorkspaceDatabase } from "../../../../db/database.service";
import {
  latePaymentRecoveries,
  orders,
  paymentAttempts,
  reservationPaymentWindows,
  workspaceReservations,
} from "../../../../db/schema";
import { isReusableAttemptState } from "../checkout/reusable-payment-attempt";
import {
  isVerifiableProviderPaymentAttempt,
  type VerifiableProviderPaymentAttempt,
} from "../payment/verifiable-provider-payment-attempt";
import { toPaymentAttempt } from "./payment-attempt.repository";
import { hasUnsettledNotification } from "./unsettled-payment-notification";
import {
  holdsUnsettledProviderMoney,
  type UnsettledPaymentProblem,
  unsettledProviderMoneyStatuses,
} from "./unsettled-provider-money";

/** A card payment to ask its provider about. */
export interface UnreportedPaymentCheck {
  readonly attempt: VerifiableProviderPaymentAttempt;
  readonly correlationId: string;
  readonly isSharedWindowCard: boolean;
  /** The payment and its order still wait for an outcome. */
  readonly isOpen: boolean;
}

export interface IUnreportedPaymentRepository {
  /**
   * Claims up to `limit` card payments of reservations that are over here
   * without money, so nothing else asks the provider about them, and stamps
   * them as checked at `checkedAt`. That covers attempts that failed, were
   * cancelled or expired, and the card of a shared window whose order settled
   * another way. A payment already in late-payment recovery is left out.
   *
   * It also covers an open payment nothing else is sure to settle: its
   * notification never settled, or its hold ran out before `endedBefore`.
   *
   * Attempts created after `createdAfter` qualify, an ended one once untouched
   * since `endedBefore`. One created after `recentCreatedAfter` is due when last
   * checked at or before `recentCheckedBefore`, an older one at or before
   * `checkedBefore`, and either at once when a newer notification didn't
   * settle. One whose money staff have to settle stays due like a recent one,
   * however old it is, until the provider reports it settled. Never-checked
   * attempts come first. Concurrent runs skip
   * each other's claims.
   */
  readonly claimChecks: (input: {
    readonly providers: readonly PaymentProvider[];
    readonly limit: number;
    readonly checkedAt: Temporal.Instant;
    readonly endedBefore: Temporal.Instant;
    readonly createdAfter: Temporal.Instant;
    readonly recentCreatedAfter: Temporal.Instant;
    readonly recentCheckedBefore: Temporal.Instant;
    readonly checkedBefore: Temporal.Instant;
  }) => Effect.Effect<
    readonly UnreportedPaymentCheck[],
    EffectDrizzleQueryError | SqlError.SqlError
  >;
  /**
   * Backdates the check of an attempt whose provider didn't answer to
   * `dueSince`, unless another run claimed it since `checkedAt`.
   */
  readonly returnCheck: (input: {
    readonly paymentAttemptId: PaymentAttemptId;
    readonly checkedAt: Temporal.Instant;
    readonly dueSince: Temporal.Instant;
  }) => Effect.Effect<void, EffectDrizzleQueryError>;
  /**
   * Stores what the check at `checkedAt` found: money staff have to settle at
   * the provider, or none any more. A payment settled or claimed again since
   * stays as it is.
   */
  readonly recordUnsettledMoney: (input: {
    readonly paymentAttemptId: PaymentAttemptId;
    readonly checkedAt: Temporal.Instant;
    readonly problem: UnsettledPaymentProblem | undefined;
    readonly providerStatus: string | undefined;
  }) => Effect.Effect<void, EffectDrizzleQueryError>;
}

export class UnreportedPaymentRepository extends Context.Service<
  UnreportedPaymentRepository,
  IUnreportedPaymentRepository
>()("@deskohub-workspace/checkout/UnreportedPaymentRepository") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const { db, transaction } = yield* WorkspaceDatabase;
      return {
        claimChecks: Effect.fn("UnreportedPaymentRepository.claimChecks")(
          function* (input) {
            // Lock the batch in its own statement: as a subquery of the
            // update, Postgres may re-run it and claim more than `limit`.
            const attemptIsOpen = inArray(paymentAttempts.state, [
              "created",
              "pending",
            ]);
            const endedUnpaid = and(
              lte(paymentAttempts.updatedAt, input.endedBefore),
              or(
                inArray(paymentAttempts.state, [
                  "failed",
                  "cancelled",
                  "expired",
                ]),
                and(
                  attemptIsOpen,
                  isNotNull(reservationPaymentWindows.cardAttemptId),
                  ne(workspaceReservations.paymentState, "pending")
                )
              )
            );
            const openWithoutFollowUp = and(
              attemptIsOpen,
              eq(workspaceReservations.paymentState, "pending"),
              or(
                hasUnsettledNotification(db, { now: input.checkedAt }),
                and(
                  eq(workspaceReservations.reservationState, "held"),
                  lte(
                    workspaceReservations.reservationHoldExpiresAt,
                    input.endedBefore
                  )
                )
              )
            );
            const batch = yield* transaction(
              Effect.gen(function* () {
                const batch = yield* db
                  .select({
                    attempt: paymentAttempts,
                    correlationId: orders.correlationId,
                    paymentState: workspaceReservations.paymentState,
                    sharedCardAttemptId:
                      reservationPaymentWindows.cardAttemptId,
                  })
                  .from(paymentAttempts)
                  .innerJoin(orders, eq(orders.id, paymentAttempts.orderId))
                  .innerJoin(
                    workspaceReservations,
                    eq(
                      workspaceReservations.id,
                      paymentAttempts.workspaceReservationId
                    )
                  )
                  .leftJoin(
                    reservationPaymentWindows,
                    eq(
                      reservationPaymentWindows.cardAttemptId,
                      paymentAttempts.id
                    )
                  )
                  .leftJoin(
                    latePaymentRecoveries,
                    eq(
                      latePaymentRecoveries.paymentAttemptId,
                      paymentAttempts.id
                    )
                  )
                  .where(
                    and(
                      inArray(paymentAttempts.provider, input.providers),
                      isNotNull(paymentAttempts.providerOrderId),
                      isNotNull(paymentAttempts.securityToken),
                      isNull(latePaymentRecoveries.paymentAttemptId),
                      or(
                        gt(paymentAttempts.createdAt, input.createdAfter),
                        holdsUnsettledProviderMoney
                      ),
                      or(endedUnpaid, openWithoutFollowUp),
                      or(
                        isNull(paymentAttempts.refundCheckedAt),
                        hasUnsettledNotification(db, {
                          now: input.checkedAt,
                          sinceLastCheck: true,
                        }),
                        lte(
                          paymentAttempts.refundCheckedAt,
                          input.checkedBefore
                        ),
                        and(
                          or(
                            gt(
                              paymentAttempts.createdAt,
                              input.recentCreatedAfter
                            ),
                            holdsUnsettledProviderMoney
                          ),
                          lte(
                            paymentAttempts.refundCheckedAt,
                            input.recentCheckedBefore
                          )
                        )
                      )
                    )
                  )
                  .orderBy(
                    sql`${paymentAttempts.refundCheckedAt} asc nulls first`,
                    asc(paymentAttempts.updatedAt),
                    asc(paymentAttempts.id)
                  )
                  .limit(input.limit)
                  .for("update", { of: paymentAttempts, skipLocked: true });
                if (batch.length === 0) return batch;
                yield* db
                  .update(paymentAttempts)
                  .set({ refundCheckedAt: input.checkedAt })
                  .where(
                    inArray(
                      paymentAttempts.id,
                      batch.map(({ attempt }) => attempt.id)
                    )
                  );
                return batch;
              })
            );
            return batch.flatMap((row): UnreportedPaymentCheck[] => {
              const attempt = toPaymentAttempt(row.attempt);
              return isVerifiableProviderPaymentAttempt(attempt)
                ? [
                    {
                      attempt,
                      correlationId: row.correlationId,
                      isSharedWindowCard: row.sharedCardAttemptId !== null,
                      isOpen:
                        row.paymentState === "pending" &&
                        isReusableAttemptState(attempt.state),
                    },
                  ]
                : [];
            });
          }
        ),
        returnCheck: Effect.fn("UnreportedPaymentRepository.returnCheck")(
          function* (input) {
            yield* db
              .update(paymentAttempts)
              .set({ refundCheckedAt: input.dueSince })
              .where(
                and(
                  eq(paymentAttempts.id, input.paymentAttemptId),
                  eq(paymentAttempts.refundCheckedAt, input.checkedAt)
                )
              );
          }
        ),
        recordUnsettledMoney: Effect.fn(
          "UnreportedPaymentRepository.recordUnsettledMoney"
        )(function* (input) {
          yield* db
            .update(paymentAttempts)
            .set({
              lastProviderStatus: input.problem
                ? unsettledProviderMoneyStatuses[input.problem]
                : (input.providerStatus ?? null),
            })
            .where(
              and(
                eq(paymentAttempts.id, input.paymentAttemptId),
                eq(paymentAttempts.refundCheckedAt, input.checkedAt),
                ne(paymentAttempts.state, "paid"),
                input.problem ? undefined : holdsUnsettledProviderMoney
              )
            );
        }),
      } satisfies IUnreportedPaymentRepository;
    })
  );
}
