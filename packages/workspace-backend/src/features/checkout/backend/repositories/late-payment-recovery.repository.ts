import type { DotyposReservationId } from "@deskohub/dotypos";
import type { PaymentAttemptId } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  and,
  asc,
  desc,
  eq,
  getColumns,
  gt,
  inArray,
  lte,
  ne,
  or,
  sql,
} from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Context, Data, Effect, Layer, Option } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import {
  WorkspaceDatabase,
  type WorkspaceDatabaseClient,
  WorkspaceTransaction,
} from "../../../../db/database.service";
import { equalsAny } from "../../../../db/equals-any";
import { readNeeds, recoveryNeed } from "../../../../db/recovery-need";
import type { PaymentAttemptUnpaidOutcome } from "../../../../db/schema";
import {
  type LatePaymentRecovery,
  type LatePaymentRecoveryState,
  latePaymentRecoveries,
  type PaymentRefundState,
  paymentAttempts,
  type WorkspaceReservationRow,
  workspaceReservations,
} from "../../../../db/schema";
import { activeCheckoutSessionIndex } from "../../../../db/schema/workspace-reservations";
import { findViolatedConstraint } from "../../../../db/sql-constraint";
import { recordCustomerEvent } from "../../../../shared/backend/customer-events/customer-event-outbox";
import {
  type ReadLimitExceededError,
  readLimitSentinel,
  requireWithinReadLimit,
} from "../../../../shared/backend/read-limit";
import type { DiscountClaimError } from "../../../discounts/errors";
import { PromotionClaims } from "../../../discounts/promotion-claims";
import {
  consumeEntryPackClaim,
  type EntryPackUnavailableError,
  releaseReservedEntryPackClaim,
  reserveReleasedEntryPackClaim,
} from "../../../passes/backend/entry-pack-redemption";
import { ReferralInvitationLedger } from "../../../referrals/referral-invitation-ledger";
import { explainedFailureColumns } from "../../../reservation/backend/hold-outcome";
import { recoveryClaimTimeout } from "../payment/recovery-claim-timeout";
import { explainedEndingColumns } from "../payment/unpaid-outcome";
import { resolveFioRecoverySettlement } from "./fio-payment-settlement.repository";
import { isCancelledOnRequest } from "./payment-lifecycle.repository";

/**
 * Availability and table assignment treat an unpaid hold past its deadline as
 * free inventory, so a late payment may reuse its original hold only while the
 * deadline is still this far away. The margin keeps a concurrent availability
 * check on another instance from observing the hold as expired before the
 * recovery transaction marks it paid.
 */
export const reusableHoldMinimumRemaining = {
  minutes: 1,
} as const;

export class LatePaymentRecoveryStateError extends Data.TaggedError(
  "LatePaymentRecoveryStateError"
)<{
  readonly operation: string;
  readonly paymentAttemptId: PaymentAttemptId;
  readonly message: string;
}> {}

export class LatePaymentRecoverySessionTakenError extends Data.TaggedError(
  "LatePaymentRecoverySessionTakenError"
)<{
  readonly paymentAttemptId: PaymentAttemptId;
}> {}

/**
 * The original hold stopped being reusable (its deadline reached the safety
 * margin or its local state changed) before the settlement acquired its lock.
 * Recovery continues by releasing the hold and creating the reservation again.
 */
export class OriginalHoldNotReusableError extends Data.TaggedError(
  "OriginalHoldNotReusableError"
)<{
  readonly paymentAttemptId: PaymentAttemptId;
  readonly message: string;
}> {}

/**
 * A recovery run holds one of the reservation's late payments, freshly or
 * past its claim timeout, so an operator cancellation must wait for the run
 * to settle it.
 */
export class LatePaymentRecoveryProcessingError extends Data.TaggedError(
  "LatePaymentRecoveryProcessingError"
)<{
  readonly workspaceReservationId: WorkspaceReservationId;
  readonly message: string;
}> {}

/**
 * Staff or the customer cancelled the reservation, so its late payment settles
 * only as a refund.
 */
export class LatePaymentRecoveryCancelledError extends Data.TaggedError(
  "LatePaymentRecoveryCancelledError"
)<{
  readonly paymentAttemptId: PaymentAttemptId;
  readonly message: string;
}> {}

/** Why a late payment is refunded after staff or a withdrawal cancelled its reservation. */
export const latePaymentAfterRequestedCancellationFailureCode =
  "late_payment_after_requested_cancellation";

/** Why a payment is refunded after its unfinished bank step cost the booking. */
export const latePaymentAfterUnfinishedBankStepFailureCode =
  "late_payment_after_unfinished_bank_step";

/** Why a payment whose money went back while it was recovered books nothing. */
export const latePaymentMoneyReturnedFailureCode =
  "late_payment_money_returned";

/** A recovery a run claimed, with why its payment attempt ended unpaid. */
export type ClaimedLatePaymentRecovery = LatePaymentRecovery & {
  readonly attemptUnpaidOutcome?: PaymentAttemptUnpaidOutcome | null;
};

type LatePaymentProviderFacts = {
  /** Absent when the status page's provider verification found the payment. */
  readonly webhookEventId?: string;
  readonly providerOperationId?: string;
  readonly providerStatus?: string;
  readonly verifiedPaidAt: Temporal.Instant;
};

type RecoverySettlementInput = {
  readonly paymentAttemptId: PaymentAttemptId;
  readonly workspaceReservationId: WorkspaceReservationId;
};

type RecoverySettlement = RecoverySettlementInput & {
  readonly state: "recovered" | "refund_required" | "review_required";
  readonly failureCode?: string;
  readonly recoveredDotyposReservationId?: DotyposReservationId;
  readonly reservationState?: "confirmed" | "held";
  readonly completedAt: Temporal.Instant;
  readonly moneyReturned?: ReturnedLatePaymentMoney;
};

/** How much of the money the provider already gave back. */
export type ReturnedLatePaymentMoney = "fully" | "partly";

export type LatePaymentRecoveryRepositoryError =
  | DiscountClaimError
  | EntryPackUnavailableError
  | EffectDrizzleQueryError
  | LatePaymentRecoveryCancelledError
  | LatePaymentRecoverySessionTakenError
  | LatePaymentRecoveryStateError
  | OriginalHoldNotReusableError
  | SqlError;

/**
 * A late-payment recovery as the customer may see it: when the late payment
 * was verified and how the recovery ended. Leaves out provider webhook and
 * operation ids, provider statuses, Dotypos reservation ids and failure codes.
 */
export type CustomerLatePaymentRecoveryRecord = {
  readonly workspaceReservationId: WorkspaceReservationId;
  readonly state: LatePaymentRecoveryState;
  readonly verifiedPaidAt: Temporal.Instant;
  /** `null` while the recovery is pending or processing. */
  readonly completedAt: Temporal.Instant | null;
};

export interface ILatePaymentRecoveryRepository {
  readonly start: (
    input: RecoverySettlementInput & LatePaymentProviderFacts
  ) => Effect.Effect<LatePaymentRecovery, LatePaymentRecoveryRepositoryError>;
  readonly findByPaymentAttemptId: (
    paymentAttemptId: PaymentAttemptId
  ) => Effect.Effect<LatePaymentRecovery | null, EffectDrizzleQueryError>;
  readonly findLatestByWorkspaceReservationId: (
    workspaceReservationId: WorkspaceReservationId
  ) => Effect.Effect<LatePaymentRecovery | null, EffectDrizzleQueryError>;
  /**
   * Every late-payment recovery of the given reservations, oldest first. The
   * caller owns the reservations' customer scope and the `limit`, which
   * bounds the whole result: more matching recoveries fail with
   * `ReadLimitExceededError` and return nothing.
   */
  readonly listForReservations: (input: {
    readonly workspaceReservationIds: readonly WorkspaceReservationId[];
    readonly limit: number;
  }) => Effect.Effect<
    readonly CustomerLatePaymentRecoveryRecord[],
    EffectDrizzleQueryError | ReadLimitExceededError
  >;
  /**
   * Recoveries that wait without a run, longest first: `pending` ones last
   * touched at or before `pendingBefore`, and `processing` ones whose run
   * claimed them at or before `staleProcessingBefore` and never settled them.
   */
  readonly selectStalled: (input: {
    readonly pendingBefore: Temporal.Instant;
    readonly staleProcessingBefore: Temporal.Instant;
    readonly limit: number;
  }) => Effect.Effect<readonly PaymentAttemptId[], EffectDrizzleQueryError>;
  readonly claim: (input: {
    readonly paymentAttemptId: PaymentAttemptId;
    readonly staleProcessingBefore: Temporal.Instant;
  }) => Effect.Effect<
    ClaimedLatePaymentRecovery | null,
    EffectDrizzleQueryError
  >;
  /** Whether another booking took this reservation's place. */
  readonly isReplaced: (
    workspaceReservationId: WorkspaceReservationId
  ) => Effect.Effect<boolean, EffectDrizzleQueryError>;
  readonly completeUsingOriginalReservation: (
    input: RecoverySettlementInput & {
      readonly reservationState: "confirmed" | "held";
      readonly completedAt: Temporal.Instant;
    }
  ) => Effect.Effect<void, LatePaymentRecoveryRepositoryError>;
  readonly completeWithReplacement: (
    input: RecoverySettlementInput & {
      readonly recoveredDotyposReservationId: DotyposReservationId;
      readonly reservationState: "confirmed" | "held";
      readonly completedAt: Temporal.Instant;
    }
  ) => Effect.Effect<void, LatePaymentRecoveryRepositoryError>;
  /**
   * Settles the payment as a refund: still owed, unless the money already went
   * back in full. After a partial refund the whole amount stays the target, so
   * the refund is owed until the provider returned the rest.
   */
  readonly requireRefund: (
    input: RecoverySettlementInput & {
      readonly failureCode: string;
      readonly completedAt: Temporal.Instant;
      readonly moneyReturned?: ReturnedLatePaymentMoney;
    }
  ) => Effect.Effect<void, LatePaymentRecoveryRepositoryError>;
  readonly requireReview: (
    input: RecoverySettlementInput & {
      readonly failureCode: string;
      readonly completedAt: Temporal.Instant;
    }
  ) => Effect.Effect<void, LatePaymentRecoveryRepositoryError>;
}

export class LatePaymentRecoveryRepository extends Context.Service<
  LatePaymentRecoveryRepository,
  ILatePaymentRecoveryRepository
>()("@deskohub-workspace/checkout/LatePaymentRecoveryRepository") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const { db, transaction } = yield* WorkspaceDatabase;

      const findByPaymentAttemptId = Effect.fn(
        "LatePaymentRecoveryRepository.findByPaymentAttemptId"
      )(function* (paymentAttemptId: PaymentAttemptId) {
        const [recovery] = yield* db
          .select()
          .from(latePaymentRecoveries)
          .where(eq(latePaymentRecoveries.paymentAttemptId, paymentAttemptId))
          .limit(1);
        return recovery ?? null;
      });

      const settle = Effect.fn("LatePaymentRecoveryRepository.settle")(
        function* (input: RecoverySettlement) {
          yield* transaction(
            Effect.gen(function* () {
              const recovery = yield* lockSettlementRecovery(input);
              if (recovery.state === input.state) return;
              if (recovery.state !== "processing") {
                return yield* recoveryStateError(
                  "settle",
                  input.paymentAttemptId,
                  "Only a processing late-payment recovery can settle."
                );
              }

              yield* settleLockedRecovery(input, recovery);
            })
          );
        }
      );
      return {
        findByPaymentAttemptId,
        findLatestByWorkspaceReservationId: Effect.fn(
          "LatePaymentRecoveryRepository.findLatestByWorkspaceReservationId"
        )(function* (workspaceReservationId) {
          const [recovery] = yield* db
            .select()
            .from(latePaymentRecoveries)
            .where(
              eq(
                latePaymentRecoveries.workspaceReservationId,
                workspaceReservationId
              )
            )
            .orderBy(
              desc(latePaymentRecoveries.createdAt),
              desc(latePaymentRecoveries.paymentAttemptId)
            )
            .limit(1);
          return recovery ?? null;
        }),
        listForReservations: Effect.fn(
          "LatePaymentRecoveryRepository.listForReservations"
        )(function* (input) {
          if (input.workspaceReservationIds.length === 0) return [];

          const rows = yield* db
            .select({
              workspaceReservationId:
                latePaymentRecoveries.workspaceReservationId,
              state: latePaymentRecoveries.state,
              verifiedPaidAt: latePaymentRecoveries.verifiedPaidAt,
              completedAt: latePaymentRecoveries.completedAt,
            })
            .from(latePaymentRecoveries)
            .where(
              equalsAny(
                latePaymentRecoveries.workspaceReservationId,
                input.workspaceReservationIds
              )
            )
            .orderBy(
              asc(latePaymentRecoveries.createdAt),
              asc(latePaymentRecoveries.paymentAttemptId)
            )
            .limit(readLimitSentinel(input.limit));
          return yield* requireWithinReadLimit(rows, input.limit);
        }),
        start: Effect.fn("LatePaymentRecoveryRepository.start")(
          function* (input) {
            return yield* transaction(
              Effect.gen(function* () {
                const dotyposCustomerId = yield* findRecoveryCustomer(
                  "start",
                  input
                );
                yield* ReferralInvitationLedger.lockFirstBooking({
                  dotyposCustomerId,
                  records: "nothing",
                });
                // Lock the attempt before looking for an existing recovery so
                // a concurrent webhook and status-page verification serialize
                // here and the later one observes the committed recovery.
                const [attempt] = yield* db
                  .select({ state: paymentAttempts.state })
                  .from(paymentAttempts)
                  .where(
                    and(
                      eq(paymentAttempts.id, input.paymentAttemptId),
                      eq(
                        paymentAttempts.workspaceReservationId,
                        input.workspaceReservationId
                      )
                    )
                  )
                  .limit(1)
                  .for("update");

                const [existing] = yield* db
                  .select()
                  .from(latePaymentRecoveries)
                  .where(
                    eq(
                      latePaymentRecoveries.paymentAttemptId,
                      input.paymentAttemptId
                    )
                  )
                  .limit(1);
                if (existing) {
                  yield* linkLateWebhookToAttempt(input, existing);
                  return existing;
                }

                const [reservation] = yield* db
                  .select()
                  .from(workspaceReservations)
                  .where(
                    eq(workspaceReservations.id, input.workspaceReservationId)
                  )
                  .limit(1)
                  .for("update");
                if (
                  !(
                    attempt &&
                    isLateSettledAttemptState(attempt.state) &&
                    reservation?.dotyposReservationId
                  )
                ) {
                  return yield* recoveryStateError(
                    "start",
                    input.paymentAttemptId,
                    "Late-payment recovery requires a terminal attempt and its Dotypos reservation."
                  );
                }

                const [recovery] = yield* db
                  .insert(latePaymentRecoveries)
                  .values({
                    paymentAttemptId: input.paymentAttemptId,
                    workspaceReservationId: input.workspaceReservationId,
                    webhookEventId: input.webhookEventId,
                    providerOperationId: input.providerOperationId,
                    providerStatus: input.providerStatus,
                    state: "pending",
                    originalDotyposReservationId:
                      reservation.dotyposReservationId,
                    verifiedPaidAt: input.verifiedPaidAt,
                  })
                  .returning();
                if (!recovery) {
                  return yield* Effect.die(
                    "Late-payment recovery insert returned no row."
                  );
                }
                return recovery;
              })
            );
          }
        ),
        selectStalled: Effect.fn("LatePaymentRecoveryRepository.selectStalled")(
          function* (input) {
            const rows = yield* db
              .select({ id: latePaymentRecoveries.paymentAttemptId })
              .from(latePaymentRecoveries)
              .where(
                or(
                  and(
                    pendingRecovery,
                    lte(latePaymentRecoveries.updatedAt, input.pendingBefore)
                  ),
                  and(
                    processingRecovery,
                    lte(
                      latePaymentRecoveries.claimedAt,
                      input.staleProcessingBefore
                    )
                  )
                )
              )
              .orderBy(
                asc(latePaymentRecoveries.updatedAt),
                asc(latePaymentRecoveries.paymentAttemptId)
              )
              .limit(input.limit);
            return rows.map(({ id }) => id);
          }
        ),
        claim: Effect.fn("LatePaymentRecoveryRepository.claim")(
          function* (input) {
            const claimedAt = Temporal.Now.instant();
            const [claimed] = yield* db
              .update(latePaymentRecoveries)
              .set({
                state: "processing",
                claimedAt,
                updatedAt: claimedAt,
              })
              .where(
                and(
                  eq(
                    latePaymentRecoveries.paymentAttemptId,
                    input.paymentAttemptId
                  ),
                  or(
                    eq(latePaymentRecoveries.state, "pending"),
                    and(
                      eq(latePaymentRecoveries.state, "processing"),
                      lte(
                        latePaymentRecoveries.claimedAt,
                        input.staleProcessingBefore
                      )
                    )
                  )
                )
              )
              .returning({
                ...getColumns(latePaymentRecoveries),
                attemptUnpaidOutcome: sql<PaymentAttemptUnpaidOutcome | null>`(select ${paymentAttempts.unpaidOutcome} from ${paymentAttempts} where ${paymentAttempts.id} = ${latePaymentRecoveries.paymentAttemptId})`,
              });
            return claimed ?? null;
          }
        ),
        isReplaced: Effect.fn("LatePaymentRecoveryRepository.isReplaced")(
          function* (workspaceReservationId) {
            const [reservation] = yield* db
              .select()
              .from(workspaceReservations)
              .where(eq(workspaceReservations.id, workspaceReservationId))
              .limit(1);
            return reservation ? yield* isReplaced(db, reservation) : false;
          }
        ),
        completeUsingOriginalReservation: Effect.fn(
          "LatePaymentRecoveryRepository.completeUsingOriginalReservation"
        )((input) =>
          settle({
            ...input,
            state: "recovered",
          })
        ),
        completeWithReplacement: Effect.fn(
          "LatePaymentRecoveryRepository.completeWithReplacement"
        )((input) =>
          settle({
            ...input,
            state: "recovered",
          })
        ),
        requireRefund: Effect.fn("LatePaymentRecoveryRepository.requireRefund")(
          (input) =>
            settle({
              ...input,
              state: "refund_required",
            })
        ),
        requireReview: Effect.fn("LatePaymentRecoveryRepository.requireReview")(
          (input) =>
            settle({
              ...input,
              state: "review_required",
            })
        ),
      } satisfies ILatePaymentRecoveryRepository;
    })
  );
}

/** Reads the reservation's customer, whose first-booking lock comes next. */
const findRecoveryCustomer = Effect.fnUntraced(function* (
  operation: "start" | "settle",
  input: RecoverySettlementInput
) {
  const { db } = yield* WorkspaceTransaction;
  const [reservationIdentity] = yield* db
    .select({
      dotyposCustomerId: workspaceReservations.dotyposCustomerId,
    })
    .from(workspaceReservations)
    .where(eq(workspaceReservations.id, input.workspaceReservationId))
    .limit(1);
  if (!reservationIdentity) {
    return yield* recoveryStateError(
      operation,
      input.paymentAttemptId,
      "Late-payment reservation was not found."
    );
  }
  return reservationIdentity.dotyposCustomerId;
});

/** Takes settlement's locks in order, then locks the recovery row. */
const lockSettlementRecovery = Effect.fnUntraced(function* (
  input: RecoverySettlementInput
) {
  const { db } = yield* WorkspaceTransaction;
  const dotyposCustomerId = yield* findRecoveryCustomer("settle", input);
  yield* ReferralInvitationLedger.lockFirstBooking({
    dotyposCustomerId,
    records: { claimOf: input.paymentAttemptId },
  });

  const [recovery] = yield* db
    .select()
    .from(latePaymentRecoveries)
    .where(
      and(
        eq(latePaymentRecoveries.paymentAttemptId, input.paymentAttemptId),
        eq(
          latePaymentRecoveries.workspaceReservationId,
          input.workspaceReservationId
        )
      )
    )
    .limit(1)
    .for("update");
  if (!recovery) {
    return yield* recoveryStateError(
      "settle",
      input.paymentAttemptId,
      "Late-payment recovery was not found."
    );
  }
  return recovery;
});

const lockSettlementReservation = Effect.fnUntraced(function* (
  input: RecoverySettlementInput
) {
  const { db } = yield* WorkspaceTransaction;
  const [reservation] = yield* db
    .select()
    .from(workspaceReservations)
    .where(eq(workspaceReservations.id, input.workspaceReservationId))
    .limit(1)
    .for("update");
  if (!reservation) {
    return yield* recoveryStateError(
      "settle",
      input.paymentAttemptId,
      "Late-payment reservation was not found."
    );
  }
  return reservation;
});

/**
 * Settles a recovery whose row the caller locked after the first-booking
 * lock: marks the late payment paid, records the outcome on the active
 * attempt's reservation and resolves its Fio receipt.
 */
const settleLockedRecovery = Effect.fnUntraced(function* (
  input: RecoverySettlement,
  recovery: LatePaymentRecovery
) {
  const reservation = yield* lockSettlementReservation(input);
  const isActiveAttempt =
    reservation.activePaymentAttemptId === input.paymentAttemptId;
  yield* requireSettlingAttempt(input, isActiveAttempt);
  yield* requireSettlementHold(input, reservation);

  if (input.state === "recovered") {
    yield* requireNoRequestedCancellation(input, reservation);
    yield* requireNoNewerCheckoutReservation(input, reservation);
    yield* ReferralInvitationLedger.ensureFirstPaid({
      dotyposCustomerId: reservation.dotyposCustomerId,
      workspaceReservationId: input.workspaceReservationId,
      paymentAttemptId: input.paymentAttemptId,
    });
  }

  const provider = yield* markLatePaymentAttemptPaid(input, recovery);

  // Both recovery and payment retry take the active checkout session slot
  // before locking the holder to readmit an entry.
  if (isActiveAttempt) yield* settleActiveReservation(input, recovery);

  if (input.state === "recovered") {
    yield* reserveReleasedEntryPackClaim(input.workspaceReservationId);
    yield* consumeEntryPackClaim(input.workspaceReservationId);
    yield* PromotionClaims.redeem({
      paymentAttemptId: input.paymentAttemptId,
      redeemedAt: recovery.verifiedPaidAt,
      readmitReleased: true,
    });
    yield* ReferralInvitationLedger.redeem({
      paymentAttemptId: input.paymentAttemptId,
      workspaceReservationId: input.workspaceReservationId,
      redeemedAt: recovery.verifiedPaidAt,
      readmitReleased: true,
    });
  }

  if (isActiveAttempt && input.state === "refund_required") {
    yield* releaseReservedEntryPackClaim(input.workspaceReservationId);
  }

  yield* markRecoverySettled(input, recovery);
  if (provider === "fio" && recovery.providerOperationId) {
    yield* resolveFioRecoverySettlement({
      paymentAttemptId: input.paymentAttemptId,
      movementId: recovery.providerOperationId,
      disposition: input.state === "recovered" ? "winner" : input.state,
    });
  }
});

/**
 * Locks the reservation's open late-payment recoveries for an operator
 * cancellation, in its claim transaction. The caller already holds the
 * first-booking lock and locks the reservation row after this, the order
 * settlement takes them in. Fails while a recovery run holds one, freshly or
 * past its claim timeout, so the run settles it rather than the cancellation.
 * Returns the pending recoveries for `refundRecoveriesForCancellation`.
 */
export const lockRecoveriesForCancellation = Effect.fnUntraced(function* (
  workspaceReservationId: WorkspaceReservationId
) {
  const { db } = yield* WorkspaceTransaction;
  const open = yield* db
    .select()
    .from(latePaymentRecoveries)
    .where(
      and(
        eq(
          latePaymentRecoveries.workspaceReservationId,
          workspaceReservationId
        ),
        inArray(latePaymentRecoveries.state, ["pending", "processing"])
      )
    )
    .orderBy(asc(latePaymentRecoveries.paymentAttemptId))
    .for("update");
  if (open.some((recovery) => recovery.state === "processing")) {
    return yield* new LatePaymentRecoveryProcessingError({
      workspaceReservationId,
      message:
        "A late payment for this reservation is being recovered. Try again in a few minutes.",
    });
  }
  return open;
});

/**
 * Settles the pending recoveries `lockRecoveriesForCancellation` locked as
 * refunds, after the operator cancellation claimed their reservation in the
 * same transaction, as a recovery run would. `completedAt` is the claim's
 * instant, so the reservation keeps the update time the claim recorded.
 */
export const refundRecoveriesForCancellation = Effect.fnUntraced(function* (
  recoveries: readonly LatePaymentRecovery[],
  completedAt: Temporal.Instant
) {
  for (const recovery of recoveries) {
    yield* settleLockedRecovery(
      {
        paymentAttemptId: recovery.paymentAttemptId,
        workspaceReservationId: recovery.workspaceReservationId,
        state: "refund_required",
        failureCode: latePaymentAfterRequestedCancellationFailureCode,
        completedAt,
      },
      recovery
    );
  }
});

/** A requested cancellation stands, so its late payment is not recovered. */
const requireNoRequestedCancellation = (
  input: RecoverySettlement,
  reservation: WorkspaceReservationRow
) =>
  isCancelledOnRequest(reservation)
    ? Effect.fail(
        new LatePaymentRecoveryCancelledError({
          paymentAttemptId: input.paymentAttemptId,
          message:
            "Staff or the customer cancelled the reservation, so its late payment can only be refunded.",
        })
      )
    : Effect.void;

/** A superseded attempt can only settle as a refund. */
const requireSettlingAttempt = (
  input: RecoverySettlement,
  isActiveAttempt: boolean
) =>
  !isActiveAttempt && input.state !== "refund_required"
    ? Effect.fail(
        recoveryStateError(
          "settle",
          input.paymentAttemptId,
          "Only an active payment attempt can recover the reservation."
        )
      )
    : Effect.void;

/**
 * Reusing the original hold needs it still reusable; attaching a replacement
 * needs the original reservation released.
 */
const requireSettlementHold = (
  input: RecoverySettlement,
  reservation: WorkspaceReservationRow
) => {
  if (
    input.reservationState &&
    !input.recoveredDotyposReservationId &&
    !isReusableHold(reservation, Temporal.Now.instant())
  ) {
    return Effect.fail(
      new OriginalHoldNotReusableError({
        paymentAttemptId: input.paymentAttemptId,
        message:
          "The original hold may already have been offered as free inventory.",
      })
    );
  }
  if (
    input.recoveredDotyposReservationId &&
    reservation.reservationState !== "cancelled" &&
    reservation.reservationState !== "cancellation_failed"
  ) {
    return Effect.fail(
      recoveryStateError(
        "settle",
        input.paymentAttemptId,
        "A replacement can only attach after the original reservation is released."
      )
    );
  }
  return Effect.void;
};

/**
 * Whether the customer replaced `reservation`, so its late money is refunded
 * instead of booking it again. One cancelled for a replacement
 * (`checkout_superseded`) stays replaced, whatever became of the new booking.
 * Otherwise a newer active reservation took its place: one in its checkout
 * session, or, once this recovery released the hold, one the same agent
 * client made since.
 */
const isReplaced = Effect.fnUntraced(function* (
  db: Pick<WorkspaceDatabaseClient, "select">,
  reservation: WorkspaceReservationRow
) {
  if (reservation.cancellationCause === "checkout_superseded") return true;
  const {
    agentClientId,
    authorAccountId,
    cancellationCause,
    reservationCancelledAt,
  } = reservation;
  const madeByAgentSinceRelease =
    cancellationCause === "late_payment" &&
    reservationCancelledAt &&
    agentClientId &&
    authorAccountId
      ? and(
          eq(workspaceReservations.authorAccountId, authorAccountId),
          eq(workspaceReservations.agentClientId, agentClientId),
          gt(workspaceReservations.createdAt, reservationCancelledAt)
        )
      : undefined;
  const [newer] = yield* db
    .select({ id: workspaceReservations.id })
    .from(workspaceReservations)
    .where(
      and(
        or(
          eq(
            workspaceReservations.checkoutSessionKey,
            reservation.checkoutSessionKey
          ),
          madeByAgentSinceRelease
        ),
        ne(workspaceReservations.id, reservation.id),
        gt(workspaceReservations.createdAt, reservation.createdAt),
        ne(workspaceReservations.reservationState, "cancelled")
      )
    )
    .limit(1);
  return newer !== undefined;
});

const requireNoNewerCheckoutReservation = Effect.fnUntraced(function* (
  input: RecoverySettlementInput,
  reservation: WorkspaceReservationRow
) {
  const { db } = yield* WorkspaceTransaction;
  if (yield* isReplaced(db, reservation)) {
    return yield* recoveryStateError(
      "settle",
      input.paymentAttemptId,
      "A replaced reservation cannot be recovered."
    );
  }
});

/** The refund a late payment that books nothing is settled with. */
const refundOfLatePayment = ({
  completedAt,
  moneyReturned,
}: RecoverySettlement) =>
  moneyReturned === "fully"
    ? {
        refundState: "refunded" as const,
        refundedAmountValue: sql<number>`${paymentAttempts.amountValue}`,
        refundedAt: completedAt,
      }
    : {
        // A refund Nexi already reported stays recorded.
        refundState: sql<PaymentRefundState>`case when ${paymentAttempts.refundState} = 'refunded' then 'refunded' else 'required' end`,
        ...(moneyReturned === "partly" && {
          refundTargetValue: sql<number>`${paymentAttempts.amountValue}`,
        }),
      };

const markLatePaymentAttemptPaid = Effect.fnUntraced(function* (
  input: RecoverySettlement,
  recovery: LatePaymentRecovery
) {
  const { db } = yield* WorkspaceTransaction;
  const [attempt] = yield* db
    .update(paymentAttempts)
    .set({
      state: "paid",
      ...(input.state === "refund_required" && refundOfLatePayment(input)),
      ...(recovery.webhookEventId && {
        lastWebhookEventId: recovery.webhookEventId,
      }),
      // A verified replay can fill in missing facts before this worker settles.
      lastProviderOperationId:
        recovery.providerOperationId ??
        sql`case when ${paymentAttempts.state} = 'paid' then ${paymentAttempts.lastProviderOperationId} end`,
      lastProviderStatus:
        recovery.providerStatus ??
        sql`case when ${paymentAttempts.state} = 'paid' then ${paymentAttempts.lastProviderStatus} end`,
      ...explainedEndingColumns(null),
      updatedAt: recovery.verifiedPaidAt,
    })
    .where(
      and(
        eq(paymentAttempts.id, input.paymentAttemptId),
        eq(
          paymentAttempts.workspaceReservationId,
          input.workspaceReservationId
        ),
        inArray(paymentAttempts.state, [
          "failed",
          "cancelled",
          "expired",
          "paid",
        ])
      )
    )
    .returning({ provider: paymentAttempts.provider });
  if (!attempt) {
    return yield* recoveryStateError(
      "settle",
      input.paymentAttemptId,
      "Only a terminal late payment can settle as paid."
    );
  }
  return attempt.provider;
});

/** The booking columns a settlement writes beside the payment columns. */
const settledReservationBooking = (
  input: RecoverySettlement
): Partial<typeof workspaceReservations.$inferInsert> => {
  if (input.recoveredDotyposReservationId) {
    return {
      dotyposReservationId: input.recoveredDotyposReservationId,
      reservationState: input.reservationState,
      reservationCreatedAt: input.completedAt,
      reservationConfirmedAt:
        input.reservationState === "confirmed" ? input.completedAt : null,
      reservationCancelledAt: null,
      reservationHoldExpiredAt: null,
    };
  }
  if (input.reservationState) {
    return {
      reservationState: input.reservationState,
      ...(input.reservationState === "confirmed" && {
        reservationConfirmedAt: input.completedAt,
      }),
    };
  }
  return {};
};

/** Marks the active attempt's reservation paid and records a confirmation. */
const settleActiveReservation = Effect.fnUntraced(function* (
  input: RecoverySettlement,
  recovery: LatePaymentRecovery
) {
  const { db } = yield* WorkspaceTransaction;
  const [updatedReservation] = yield* db
    .update(workspaceReservations)
    .set({
      ...settledReservationBooking(input),
      paymentState: "paid",
      paidAt: recovery.verifiedPaidAt,
      ...explainedFailureColumns(input.failureCode ?? null),
      updatedAt: input.completedAt,
    })
    .where(
      and(
        eq(workspaceReservations.id, input.workspaceReservationId),
        eq(workspaceReservations.activePaymentAttemptId, input.paymentAttemptId)
      )
    )
    .returning({
      dotyposCustomerId: workspaceReservations.dotyposCustomerId,
      reservationConfirmedAt: workspaceReservations.reservationConfirmedAt,
    })
    .pipe(
      Effect.catchIf(
        (cause) =>
          Option.exists(
            findViolatedConstraint(cause),
            (constraint) => constraint === activeCheckoutSessionIndex
          ),
        () =>
          new LatePaymentRecoverySessionTakenError({
            paymentAttemptId: input.paymentAttemptId,
          })
      )
    );
  if (!updatedReservation) {
    return yield* recoveryStateError(
      "settle",
      input.paymentAttemptId,
      "Late-payment reservation settlement failed."
    );
  }
  if (
    input.reservationState === "confirmed" &&
    updatedReservation.reservationConfirmedAt
  ) {
    yield* recordCustomerEvent({
      kind: "reservation-booked",
      occurredAt: updatedReservation.reservationConfirmedAt,
      dotyposCustomerId: updatedReservation.dotyposCustomerId,
      workspaceReservationId: input.workspaceReservationId,
    });
  }
});

const markRecoverySettled = Effect.fnUntraced(function* (
  input: RecoverySettlement,
  recovery: LatePaymentRecovery
) {
  const { db } = yield* WorkspaceTransaction;
  yield* db
    .update(latePaymentRecoveries)
    .set({
      state: input.state,
      recoveredDotyposReservationId:
        input.recoveredDotyposReservationId ??
        (input.state === "recovered"
          ? recovery.originalDotyposReservationId
          : null),
      failureCode: input.failureCode ?? null,
      completedAt: input.completedAt,
      updatedAt: input.completedAt,
    })
    .where(
      and(
        eq(latePaymentRecoveries.paymentAttemptId, input.paymentAttemptId),
        eq(latePaymentRecoveries.state, recovery.state)
      )
    );
});

/**
 * A webhook arriving after status-page verification started the recovery
 * still identifies the payment; link it to the attempt already locked here
 * rather than the recovery, whose row settlement locks before the attempt.
 */
const linkLateWebhookToAttempt = Effect.fnUntraced(function* (
  input: RecoverySettlementInput & LatePaymentProviderFacts,
  existing: LatePaymentRecovery
) {
  const { db } = yield* WorkspaceTransaction;
  if (input.webhookEventId && !existing.webhookEventId) {
    yield* db
      .update(paymentAttempts)
      .set({ lastWebhookEventId: input.webhookEventId })
      .where(eq(paymentAttempts.id, input.paymentAttemptId));
  }
});

const isLateSettledAttemptState = (state: string) =>
  state === "failed" || state === "cancelled" || state === "expired";

/**
 * Only a still-held reservation whose deadline has not been reached (with the
 * safety margin) was never visible as free inventory, so only it may be reused
 * without running the normal availability check and table assignment again.
 */
export const isReusableHold = (
  reservation: {
    readonly reservationState: string;
    readonly reservationHoldExpiresAt: Temporal.Instant | null;
  },
  now: Temporal.Instant
) =>
  reservation.reservationState === "held" &&
  reservation.reservationHoldExpiresAt !== null &&
  Temporal.Instant.compare(
    reservation.reservationHoldExpiresAt,
    now.add(reusableHoldMinimumRemaining)
  ) > 0;

const recoveryStateError = (
  operation: string,
  paymentAttemptId: PaymentAttemptId,
  message: string
) =>
  new LatePaymentRecoveryStateError({
    operation: `LatePaymentRecoveryRepository.${operation}`,
    paymentAttemptId,
    message,
  });

const pendingRecovery = eq(latePaymentRecoveries.state, "pending");
const processingRecovery = eq(latePaymentRecoveries.state, "processing");
/** Leaves a new recovery to the message its payment just queued. */
export const recoveryStalledAfter = { minutes: 2 } as const;

export const nextStalledRecoveries = Effect.fn("nextStalledRecoveries")(
  function* (now: Temporal.Instant) {
    const { db } = yield* WorkspaceDatabase;
    const due = sql`case when ${pendingRecovery} then ${latePaymentRecoveries.updatedAt} + make_interval(mins => ${recoveryStalledAfter.minutes})
    else ${latePaymentRecoveries.claimedAt} + make_interval(secs => ${recoveryClaimTimeout().seconds}) end`;
    return yield* readNeeds(
      db
        .select(recoveryNeed(now, due, latePaymentRecoveries.createdAt))
        .from(latePaymentRecoveries)
        .where(or(pendingRecovery, processingRecovery))
    );
  }
);
