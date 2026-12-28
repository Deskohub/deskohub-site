import type { PaymentAttemptId } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import type { PaymentProvider } from "@deskohub/workspace-domain/features/checkout/payment-provider";
import {
  and,
  asc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  sql,
} from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Context, Effect, Layer } from "effect";
import type { SqlError } from "effect/sql";
import {
  WorkspaceDatabase,
  type WorkspaceDatabaseClient,
} from "../../../../db/database.service";
import { readNeeds, recoveryNeed } from "../../../../db/recovery-need";
import {
  latePaymentRecoveries,
  orders,
  paymentAttempts,
  reservationPaymentWindows,
  workspaceReservations,
} from "../../../../db/schema";
import { isReusableAttemptState } from "../checkout/reusable-payment-attempt";
import { PaymentProviders } from "../payment/payment-provider";
import {
  isVerifiableProviderPaymentAttempt,
  type VerifiableProviderPaymentAttempt,
} from "../payment/verifiable-provider-payment-attempt";
import { toPaymentAttempt } from "./payment-attempt.repository";
import {
  endedCardChecks,
  notificationDue,
} from "./unsettled-payment-notification";
import {
  holdsUnsettledProviderMoney,
  recordUnsettledProviderMoney,
  type UnsettledPaymentProblem,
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
   * notification never settled, or its hold ran out at least ten minutes ago.
   *
   * Open payments keep their existing lookback and check spacing. Ended
   * cards get a single follow-up after a day, plus failed notifications.
   * Known held money remains eligible hourly without an age limit.
   * The claim stamp is a lease, never proof the provider answered.
   */
  readonly claimChecks: (input: {
    readonly providers: readonly PaymentProvider[];
    readonly limit: number;
    readonly checkedAt: Temporal.Instant;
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
            const due = cardDue(db, input.checkedAt, true);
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
                      cardCandidate(input.providers),
                      lte(due, input.checkedAt)
                    )
                  )
                  .orderBy(
                    // Keep active work and failed notifications ahead of routine follow-ups.
                    sql`case when ${holdsUnsettledProviderMoney} or ${paymentAttempts.state} in ('created','pending')
                      or ${endedCardChecks(db, input.checkedAt).notification} is not null then 0 else 1 end`,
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
                  eq(paymentAttempts.refundCheckedAt, input.checkedAt),
                  // Even an unanswered read of known held money uses its hour.
                  sql`(${endedCard} and ${holdsUnsettledProviderMoney}) is not true`
                )
              );
          }
        ),
        recordUnsettledMoney: Effect.fn(
          "UnreportedPaymentRepository.recordUnsettledMoney"
        )(function* (input) {
          yield* recordUnsettledProviderMoney(db, input);
        }),
      } satisfies IUnreportedPaymentRepository;
    })
  );
}

const cardCandidate = (providers: readonly PaymentProvider[]) =>
  and(
    inArray(paymentAttempts.provider, providers),
    inArray(paymentAttempts.state, [
      "created",
      "pending",
      "failed",
      "expired",
      "cancelled",
    ]),
    isNotNull(paymentAttempts.providerOrderId),
    isNotNull(paymentAttempts.securityToken),
    isNull(latePaymentRecoveries.paymentAttemptId)
  );

const endedCard = inArray(paymentAttempts.state, [
  "failed",
  "cancelled",
  "expired",
]);

const cardDue = (
  db: WorkspaceDatabaseClient,
  now: Temporal.Instant,
  includeFollowUp: boolean
) => {
  const open = inArray(paymentAttempts.state, ["created", "pending"]);
  const displaced = and(
    open,
    isNotNull(reservationPaymentWindows.cardAttemptId),
    ne(workspaceReservations.paymentState, "pending")
  );
  const check = paymentAttempts.refundCheckedAt;
  const notification = notificationDue(db);
  const trigger = sql`case when ${displaced} then ${paymentAttempts.updatedAt} + interval '10 minutes'
    else least(${notification}, case when ${workspaceReservations.reservationState} = 'held'
    then ${workspaceReservations.reservationHoldExpiresAt} + interval '10 minutes' end) end`;
  const spacing = sql`case when ${paymentAttempts.createdAt} > ${now.subtract({ hours: 24 })}::timestamptz
    or ${holdsUnsettledProviderMoney} then interval '1 hour' else interval '6 hours' end`;
  // A five-minute claim prevents simultaneous cron and wake reads. An
  // unanswered lookup releases it; a dead claimant ages out on its own.
  const checks = endedCardChecks(db, now);
  const endedDue = includeFollowUp ? checks.sweep : checks.notification;
  return sql`case
    when ${endedCard} and ${endedDue} is not null then greatest(${endedDue}, ${check} + interval '5 minutes')
    when ${open} and (${workspaceReservations.paymentState} = 'pending' or (${displaced}))
      and (${paymentAttempts.createdAt} > ${now.subtract({ hours: 7 * 24 })}::timestamptz or ${holdsUnsettledProviderMoney})
      and ${trigger} is not null then greatest(${trigger}, least(${check} + ${spacing}, ${notificationDue(db, check)}))
    end`;
};

export const nextUnreportedPayments = Effect.fn("nextUnreportedPayments")(
  function* (now: Temporal.Instant) {
    const { db } = yield* WorkspaceDatabase;
    const { activeProviders } = yield* PaymentProviders;
    const due = cardDue(db, now, false);
    // A failed notification can arrive days after a payment ended.
    const since = sql`coalesce(${endedCardChecks(db, now).notification}, ${paymentAttempts.createdAt})`;
    return yield* readNeeds(
      db
        .select(recoveryNeed(now, due, since))
        .from(paymentAttempts)
        .innerJoin(orders, eq(orders.id, paymentAttempts.orderId))
        .innerJoin(
          workspaceReservations,
          eq(workspaceReservations.id, paymentAttempts.workspaceReservationId)
        )
        .leftJoin(
          reservationPaymentWindows,
          eq(reservationPaymentWindows.cardAttemptId, paymentAttempts.id)
        )
        .leftJoin(
          latePaymentRecoveries,
          eq(latePaymentRecoveries.paymentAttemptId, paymentAttempts.id)
        )
        .where(and(cardCandidate(activeProviders), isNotNull(due)))
    );
  }
);
