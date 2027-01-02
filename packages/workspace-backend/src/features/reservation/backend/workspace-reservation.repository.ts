import type {
  DotyposCustomerId,
  DotyposReservationId,
} from "@deskohub/dotypos";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import type { CustomerAgentClientId } from "@deskohub/workspace-domain/features/account/customer-agent-client";
import type {
  CheckoutAttemptKey,
  CheckoutSessionKey,
  PaymentAttemptId,
} from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import type { PaymentReturnTarget } from "@deskohub/workspace-domain/features/checkout/payment-return-target";
import { endedUnpaidPaymentStates } from "@deskohub/workspace-domain/features/order/order";
import type { AgentSelectionKey } from "@deskohub/workspace-domain/features/reservation/agent-selection-key";
import type {
  StoredWorkspaceReservationDetails,
  WorkspaceReservationId,
} from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { failedHoldReleaseRetryAfter } from "@deskohub/workspace-domain/features/reservation/reservation-hold-deadline";
import type { WorkspaceReservationKind } from "@deskohub/workspace-domain/features/reservation/reservation-kind";
import type { ReservationPurpose } from "@deskohub/workspace-domain/features/reservation/reservation-purpose";
import {
  and,
  asc,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  notExists,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Context, Data, Effect, Layer, Option } from "effect";
import type { SqlError } from "effect/sql";
import {
  WorkspaceDatabase,
  type WorkspaceDatabaseClient,
  WorkspaceTransaction,
} from "../../../db/database.service";
import { retryDatabaseRead } from "../../../db/retry-database-read";
import {
  contractWithdrawals,
  customerEvents,
  fioPaymentSettlements,
  latePaymentRecoveries,
  openSpaceTableMoves,
  type PaymentAttemptRow,
  passEntryClaims,
  paymentAttempts,
  type ReservationCancellationCause,
  reservationAccessGrants,
  reservationPaymentWindows,
  type WorkspaceReservationRow,
  workspaceReservations,
} from "../../../db/schema";
import { activeCheckoutSessionIndex } from "../../../db/schema/workspace-reservations";
import { findViolatedConstraint } from "../../../db/sql-constraint";
import { postgresUuidV7 } from "../../../db/uuid-v7";
import { WorkspaceLocks } from "../../../db/workspace-locks";
import { recordCustomerEvent } from "../../../shared/backend/customer-events/customer-event-outbox";
import {
  type ReadLimitExceededError,
  readLimitSentinel,
  requireWithinReadLimit,
} from "../../../shared/backend/read-limit";
import { newestPaymentAttemptIdOf } from "../../checkout/backend/newest-payment-attempt";
import {
  type LatePaymentRecoveryProcessingError,
  type LatePaymentRecoveryRepositoryError,
  lockRecoveriesForCancellation,
  refundRecoveriesForCancellation,
} from "../../checkout/backend/repositories/late-payment-recovery.repository";
import { holdsUnsettledProviderMoney } from "../../checkout/backend/repositories/unsettled-provider-money";
import type { DiscountClaimError } from "../../discounts/errors";
import { PromotionClaims } from "../../discounts/promotion-claims";
import {
  checkEntryPackClaim,
  checkReleasedEntryPackClaim,
  type EntryPackRedemption,
  type EntryPackUnavailableError,
  type EntryPackWithdrawalCancellation,
  findReservationEntryClaim,
  isEntryPackClaimCancelledByWithdrawal,
  releaseReservedEntryPackClaim,
  reserveEntryPackClaim,
  reserveReleasedEntryPackClaim,
} from "../../passes/backend/entry-pack-redemption";
import type { UnboundPassDayHold } from "../../passes/backend/pass-day-hold-ownership";
import type { PendingPassDayCapacity } from "../../passes/backend/pending-pass-day-capacity";
import { ReferralInvitationLedger } from "../../referrals/referral-invitation-ledger";
import { retireCurrentAccessPin } from "../../reservation-access/backend/reservation-access-pins";
import { recordReservationInviteeNotices } from "../../reservation-invitees/backend/record-reservation-invitee-notices";
import {
  deleteReservationInvitees,
  recordReservationInvitees,
  type SealedReservationPeople,
} from "../../reservation-invitees/backend/reservation-invitees.service";
import { releaseWithdrawnPromotions } from "../../withdrawal/backend/withdrawn-promotions";
import { staleProcessingCutoff } from "../fulfillment-run-staleness";
import { cancellationBlockingDeliveries } from "../reservation-cancellation-policy";
import { accessUpdateFailedCondition } from "./access-update-failure";
import { makeAvailabilityClaims } from "./availability-claims";
import { dotyposWatchedReservationStates } from "./dotypos-cancellation";
import {
  explainedFailureColumns,
  holdOutcomeColumns,
  replacedDraftColumns,
} from "./hold-outcome";
import type { LocalTableCapacityClaim } from "./open-space-move-capacity";
import {
  appendReservationAuditEvent,
  type ReservationAuditAttempt,
} from "./reservation-audit";
import {
  isLiveBookingRow,
  isSupersedableRow,
} from "./reservation-supersession";
import {
  decodeRows,
  encode,
  storedReservationKind,
  type WorkspaceReservationDetailsMalformedError,
} from "./stored-reservation-details";
import {
  decodeOptionalWorkspaceReservation,
  decodeWorkspaceReservation,
  findWithdrawnReservationsWithDatabase,
  findWorkspaceReservationByIdWithDatabase,
  isWorkspaceBookingRunningWithDatabase,
  isWorkspaceReservationWithdrawnWithDatabase,
  selectCurrentWorkspaceReservationBySessionKey,
  type WorkspaceReservation,
} from "./workspace-reservation-lookup";

export {
  decodeOptionalWorkspaceReservation,
  type WorkspaceReservation,
} from "./workspace-reservation-lookup";

/** A reservation a requested cancellation holds, and the state it was in. */
export type ClaimedReservation = WorkspaceReservation & {
  readonly stateBeforeClaim: WorkspaceReservation["reservationState"];
};

/**
 * The causes of a cancellation a payment retry may book again: only the
 * order's own unpaid hold, released because it expired or for the retry.
 * An operator's cancellation, a superseded checkout or one of unknown origin
 * never is.
 */
const retryReacquirableCancellationCauses = [
  "hold_expired",
  "payment_retry",
] as const satisfies readonly ReservationCancellationCause[];

/** Whether a payment retry may book a reservation cancelled for `cause` again. */
export const isRetryReacquirableCancellation = (
  cause: ReservationCancellationCause | null
) => retryReacquirableCancellationCauses.some((own) => own === cause);

/** No late payment of the reservation was ever recovered, or is being. */
const hasNoLatePaymentRecovery = notExists(
  sql`(select 1 from ${latePaymentRecoveries} where ${latePaymentRecoveries.workspaceReservationId} = ${workspaceReservations.id})`
);

/**
 * No attempt of the reservation is open or was paid, holds money staff have to
 * settle, or received a transfer, and no late payment was ever recovered.
 */
const hasNoOpenOrReceivedPayment = (db: WorkspaceDatabaseClient) =>
  and(
    notExists(
      db
        .select({ id: paymentAttempts.id })
        .from(paymentAttempts)
        .leftJoin(
          fioPaymentSettlements,
          eq(fioPaymentSettlements.paymentAttemptId, paymentAttempts.id)
        )
        .where(
          and(
            eq(
              paymentAttempts.workspaceReservationId,
              workspaceReservations.id
            ),
            or(
              inArray(paymentAttempts.state, ["created", "pending", "paid"]),
              holdsUnsettledProviderMoney,
              isNotNull(fioPaymentSettlements.id)
            )
          )
        )
    ),
    hasNoLatePaymentRecovery
  );

/**
 * The order's active attempt is still `retriedAttemptId`, its payment ended
 * without settling, and no late payment is being recovered for it.
 */
/**
 * The order's payment ended unpaid on the retried attempt, which is still
 * its active attempt, or, once a retry cleared it, still its newest one with
 * none active; no late payment is being recovered for it.
 */
const retriedAttemptEnded = (
  db: WorkspaceDatabaseClient,
  retriedAttemptId: PaymentAttemptId
) =>
  and(
    or(
      eq(workspaceReservations.activePaymentAttemptId, retriedAttemptId),
      and(
        isNull(workspaceReservations.activePaymentAttemptId),
        sql`(${newestPaymentAttemptIdOf(db, workspaceReservations.id)}) = ${retriedAttemptId}`
      )
    ),
    inArray(workspaceReservations.paymentState, endedUnpaidPaymentStates),
    hasNoLatePaymentRecovery
  );

/** The cancellation causes an unpaid-hold release records. */
type UnpaidHoldReleaseCause = Extract<
  ReservationCancellationCause,
  "hold_expired" | "late_payment" | "payment_retry"
>;

/**
 * The reservation's identifiers and states for log annotations. Scoped
 * annotations reach every later row, query rows included, so never annotate
 * the record.
 */
export const reservationLogFields = (
  reservation: WorkspaceReservation | null | undefined
) => ({
  reservationId: reservation?.id,
  dotyposReservationId: reservation?.dotyposReservationId,
  reservationState: reservation?.reservationState,
  paymentState: reservation?.paymentState,
  fulfillmentState: reservation?.fulfillmentState,
  activePaymentAttemptId: reservation?.activePaymentAttemptId,
});

export class WorkspaceReservationStateError extends Data.TaggedError(
  "WorkspaceReservationStateError"
)<{
  readonly operation: string;
  readonly reservationId: WorkspaceReservationId;
  readonly message: string;
}> {}

/**
 * Restoring the reservation would give its checkout session a second active
 * reservation: another one took the session since it was cancelled.
 */
export class WorkspaceReservationSessionTakenError extends Data.TaggedError(
  "WorkspaceReservationSessionTakenError"
)<{
  readonly reservationId: WorkspaceReservationId;
  readonly message: string;
}> {}

/** The payment facts of a restored reservation, read in its restore. */
type RestoredReservationPaymentAttempt = Pick<
  PaymentAttemptRow,
  | "amountExponent"
  | "amountValue"
  | "currency"
  | "refundState"
  | "refundedAmountValue"
  | "state"
>;

/**
 * Another call of the same agent booking request moved it on: `reservation` is
 * no longer, or never was, the one the call has to continue from. The call
 * looks again at where the request stands.
 */
export class AgentRequestMovedOnError extends Data.TaggedError(
  "AgentRequestMovedOnError"
)<{ readonly reservation: WorkspaceReservation }> {}

export interface CreateWorkspaceReservationInput {
  readonly checkoutSessionKey: CheckoutSessionKey;
  readonly checkoutAttemptKey: CheckoutAttemptKey;
  readonly dotyposCustomerId: DotyposCustomerId;
  /** The signed-in account making the reservation. */
  readonly authorAccountId: CustomerAccountId;
  /** The customer's AI agent that started the reservation, if one did. */
  readonly agentClientId?: CustomerAgentClientId;
  /** The agent booking request the reservation answers, if an agent made it. */
  readonly agentSelectionKey?: AgentSelectionKey;
  /**
   * The request's reservation this draft comes after, null for its first. The
   * draft is only made while that still is the request's latest, so its calls
   * form one chain however they overlap. Unchecked when left out.
   */
  readonly agentFollowsReservationId?: WorkspaceReservationId | null;
  readonly reservationPurpose: ReservationPurpose;
  readonly reservationDetails: StoredWorkspaceReservationDetails;
  readonly locale: string;
  readonly reservationHoldExpiresAt?: Temporal.Instant;
  /**
   * Who is coming to an office booked with a people list, recorded with the
   * draft in its transaction: whether the contact attends, and each invitee.
   */
  readonly reservationPeople?: SealedReservationPeople;
}

/**
 * Creates the first draft of a checkout attempt. `checkoutSessionKey` and
 * `checkoutAttemptKey` are the derivations new rows store, used only when the
 * session and attempt have no row under any accepted derivation.
 */
export interface CreateWorkspaceReservationDraftInput
  extends CreateWorkspaceReservationInput {
  /** Rotation-independent lock identity of the raw checkout session. */
  readonly checkoutSessionLockKey: bigint;
  readonly acceptedCheckoutSessionKeys: readonly CheckoutSessionKey[];
  readonly acceptedCheckoutAttemptKeys: readonly CheckoutAttemptKey[];
}

/**
 * The Dotypos hold a cancellation claim is for. A claim given one takes the
 * reservation only while it still carries that hold and deadline, so a claim
 * made for a hold never takes the hold that replaced it.
 */
export interface ExpectedReservationHold {
  readonly dotyposReservationId: DotyposReservationId;
  readonly reservationHoldExpiresAt: Temporal.Instant;
}

export type { PendingPassDayCapacity } from "../../passes/backend/pending-pass-day-capacity";

export interface IWorkspaceReservationRepository {
  /**
   * Serializes draft creation per checkout session so workers with different
   * active Pay-state keys or stored lookup-key formats cannot both create a
   * first row. Returns the attempt's existing row, else the session's current
   * row, else the draft inserted under the session's already stored key.
   */
  readonly createDraft: (
    input: CreateWorkspaceReservationDraftInput
  ) => Effect.Effect<
    WorkspaceReservation,
    | AgentRequestMovedOnError
    | EffectDrizzleQueryError
    | SqlError.SqlError
    | WorkspaceReservationDetailsMalformedError
  >;
  /** Finds a reservation order. An Unlimited pass day belongs to its pass order. */
  readonly findById: (
    id: WorkspaceReservationId
  ) => Effect.Effect<
    WorkspaceReservation | null,
    EffectDrizzleQueryError | WorkspaceReservationDetailsMalformedError
  >;
  /** Whether a reservation is paid, confirmed and not over yet. */
  readonly isBookingRunning: (
    id: WorkspaceReservationId
  ) => Effect.Effect<boolean, EffectDrizzleQueryError>;
  /**
   * Whether a finished booking's new access details are not getting through
   * (`accessUpdateFailedCondition`).
   */
  readonly isAccessUpdateFailed: (
    id: WorkspaceReservationId
  ) => Effect.Effect<boolean, EffectDrizzleQueryError>;
  /**
   * Whether its customer withdrew from it, or from the Entry pack that pays
   * for it, settled or not (`isWithdrawnReservation`).
   */
  readonly isWithdrawn: (
    id: WorkspaceReservationId
  ) => Effect.Effect<boolean, EffectDrizzleQueryError>;
  /** `isWithdrawn` for a list, in one query: the withdrawn ones among `ids`. */
  readonly findWithdrawn: (
    ids: ReadonlyArray<WorkspaceReservationId>
  ) => Effect.Effect<
    ReadonlySet<WorkspaceReservationId>,
    EffectDrizzleQueryError
  >;
  /** Finds the reservation stored under any accepted derivation of one attempt. */
  readonly findByAttemptKeys: (
    checkoutAttemptKeys: readonly CheckoutAttemptKey[]
  ) => Effect.Effect<
    WorkspaceReservation | null,
    EffectDrizzleQueryError | WorkspaceReservationDetailsMalformedError
  >;
  /**
   * Returns the session key stored by the latest reservation under any
   * accepted derivation of one checkout session, so every reservation in the
   * session keeps grouping under one key across key rotation.
   */
  readonly findStoredCheckoutSessionKey: (
    checkoutSessionKeys: readonly CheckoutSessionKey[]
  ) => Effect.Effect<CheckoutSessionKey | null, EffectDrizzleQueryError>;
  /** The session's latest reservation, whatever became of it. */
  readonly findLatestByCheckoutSessionKey: (
    checkoutSessionKey: CheckoutSessionKey
  ) => Effect.Effect<
    WorkspaceReservation | null,
    EffectDrizzleQueryError | WorkspaceReservationDetailsMalformedError
  >;
  /**
   * The latest two reservations the account's agent booking request created,
   * newest first: the request's current reservation and the one before it.
   */
  readonly findLatestByAgentSelectionKey: (input: {
    readonly authorAccountId: CustomerAccountId;
    readonly agentSelectionKey: AgentSelectionKey;
  }) => Effect.Effect<
    readonly WorkspaceReservation[],
    EffectDrizzleQueryError | WorkspaceReservationDetailsMalformedError
  >;
  /**
   * The account's holds through one agent client that a new booking may
   * still supersede (`reservation-supersession.ts`).
   */
  readonly findSupersedableByAgentClient: (input: {
    readonly authorAccountId: CustomerAccountId;
    readonly agentClientId: CustomerAgentClientId;
  }) => Effect.Effect<
    readonly WorkspaceReservation[],
    EffectDrizzleQueryError | WorkspaceReservationDetailsMalformedError
  >;
  /**
   * The account's bookings of one kind that still have a place in Dotypos,
   * newest first: its holds, whatever their payment, and its paid bookings.
   */
  readonly findLiveBookingsOfAuthor: (input: {
    readonly authorAccountId: CustomerAccountId;
    readonly kind: WorkspaceReservationKind;
  }) => Effect.Effect<
    readonly {
      readonly id: WorkspaceReservationId;
      readonly dotyposReservationId: DotyposReservationId;
    }[],
    EffectDrizzleQueryError
  >;
  readonly findCurrentByCheckoutSessionKey: (
    checkoutSessionKey: CheckoutSessionKey
  ) => Effect.Effect<
    WorkspaceReservation | null,
    EffectDrizzleQueryError | WorkspaceReservationDetailsMalformedError
  >;
  readonly updateReservationDetails: (input: {
    readonly id: WorkspaceReservationId;
    readonly reservationDetails: StoredWorkspaceReservationDetails;
    readonly locale: string;
  }) => Effect.Effect<
    WorkspaceReservation,
    | EffectDrizzleQueryError
    | WorkspaceReservationDetailsMalformedError
    | WorkspaceReservationStateError
  >;
  /**
   * Stores where the reservation's hosted payment returns the customer:
   * the app a submission asked for, or none for the site's status page. The
   * last submission that hands out a payment page decides, since every
   * submission shares the order's one hosted page and return route.
   */
  readonly recordPaymentReturnTarget: (input: {
    readonly id: WorkspaceReservationId;
    readonly paymentReturnTarget: PaymentReturnTarget | undefined;
  }) => Effect.Effect<void, EffectDrizzleQueryError>;
  /** The stored payment return target; `undefined` for none or no reservation. */
  readonly findPaymentReturnTarget: (
    id: WorkspaceReservationId
  ) => Effect.Effect<PaymentReturnTarget | undefined, EffectDrizzleQueryError>;
  readonly findEntryPackClaim: (
    id: WorkspaceReservationId
  ) => ReturnType<typeof findReservationEntryClaim>;
  /**
   * Claims a draft's hold creation. The claim is owned by the stamp it
   * returns, which every outcome of the creation requires, so no request
   * records one for another's creation. Null when the draft is taken.
   */
  readonly claimHoldCreation: (
    id: WorkspaceReservationId
  ) => Effect.Effect<Temporal.Instant | null, EffectDrizzleQueryError>;
  readonly checkEntryPackAvailable: (
    id: WorkspaceReservationId,
    entryPack: EntryPackRedemption
  ) => Effect.Effect<
    void,
    EffectDrizzleQueryError | EntryPackUnavailableError | SqlError.SqlError
  >;
  /** Fails when the reservation's released Entry claim can't be taken again. */
  readonly checkReleasedEntryPackAvailable: (
    id: WorkspaceReservationId
  ) => Effect.Effect<
    void,
    EffectDrizzleQueryError | EntryPackUnavailableError | SqlError.SqlError
  >;
  readonly releaseHoldCreation: (input: {
    readonly id: WorkspaceReservationId;
    readonly claimedAt: Temporal.Instant;
    readonly holdOutcome?: "entry_pack_unavailable";
  }) => Effect.Effect<
    void,
    EffectDrizzleQueryError | WorkspaceReservationStateError
  >;
  /**
   * Records that a creation ended without a clear answer from Dotypos, with
   * the deadline its hold would have had. False when the claim already has an
   * outcome.
   */
  readonly markHoldCreationUnconfirmed: (input: {
    readonly id: WorkspaceReservationId;
    readonly claimedAt: Temporal.Instant;
    readonly reservationHoldExpiresAt: Temporal.Instant;
  }) => Effect.Effect<boolean, EffectDrizzleQueryError>;
  /**
   * Gives an unconfirmed creation up to hold cleanup before a try books under
   * another reservation. Competes with `attachHold` for the same stamp, so a
   * booking is never taken over once its replacement may exist. False when
   * the reservation changed since it was read.
   */
  readonly replaceHoldCreation: (input: {
    readonly id: WorkspaceReservationId;
    /** The `updatedAt` the caller read. */
    readonly attemptedAt: Temporal.Instant;
  }) => Effect.Effect<boolean, EffectDrizzleQueryError>;
  /**
   * Ends a draft before a changed submission books under another reservation.
   * Dotypos holds nothing for a draft, and `claimHoldCreation` takes only a
   * draft, so of a request that would still make its hold and the one that
   * replaces it exactly one wins. Does nothing once the draft is claimed.
   */
  readonly replaceDraft: (
    id: WorkspaceReservationId
  ) => Effect.Effect<void, EffectDrizzleQueryError | SqlError.SqlError>;
  /** Ends an unconfirmed creation for which Dotypos never showed a booking. */
  readonly expireHoldCreation: (input: {
    readonly id: WorkspaceReservationId;
    /** The `updatedAt` the caller read; a changed reservation is left alone. */
    readonly attemptedAt: Temporal.Instant;
    readonly expiredAt: Temporal.Instant;
  }) => Effect.Effect<void, EffectDrizzleQueryError>;
  readonly attachHold: (input: {
    readonly id: WorkspaceReservationId;
    /**
     * The creation's claim stamp, or the `updatedAt` read before its booking
     * was looked up. Team Tables fence their creation with their own claim.
     */
    readonly claimedAt?: Temporal.Instant;
    readonly dotyposReservationId: DotyposReservationId;
    readonly reservationCreatedAt: Temporal.Instant;
    readonly reservationHoldExpiresAt: Temporal.Instant;
    readonly entryPack?: EntryPackRedemption;
  }) => Effect.Effect<
    void,
    | EffectDrizzleQueryError
    | EntryPackUnavailableError
    | SqlError.SqlError
    | WorkspaceReservationStateError
  >;
  readonly markAttachFailedCancellationRequired: (input: {
    readonly id: WorkspaceReservationId;
    /** As for `attachHold`. */
    readonly claimedAt?: Temporal.Instant;
    readonly dotyposReservationId: DotyposReservationId;
    readonly reservationCreatedAt: Temporal.Instant;
    readonly failureCode: string;
    readonly holdOutcome: "cancellation_owed" | "left_for_staff" | null;
  }) => Effect.Effect<
    Temporal.Instant | null,
    EffectDrizzleQueryError | WorkspaceReservationStateError
  >;
  /**
   * Moves an unpaid `held`, `hold_expired` or `cancellation_failed`
   * reservation to `cancelling`. The returned reservation's `updatedAt` is the
   * claim's stamp: only a caller holding it may record the cancellation's
   * outcome.
   */
  readonly claimCancellation: (input: {
    readonly id: WorkspaceReservationId;
    readonly expectedHold?: ExpectedReservationHold;
    /**
     * Why the hold is released; recorded as the cancellation's cause when
     * this claim starts the cancellation. Claiming a `cancellation_failed`
     * reservation again keeps the cause its first claim recorded, so a
     * retried release never relabels another cancellation. A
     * `payment_retry` claim also requires the order's payment to have ended
     * unpaid.
     */
    readonly cause: UnpaidHoldReleaseCause;
  }) => Effect.Effect<
    WorkspaceReservation | null,
    EffectDrizzleQueryError | WorkspaceReservationDetailsMalformedError
  >;
  /**
   * Takes over an unpaid `cancelling` reservation whose claim was stamped at
   * or before `staleBefore`, restamping it, so the interrupted claimant can no
   * longer record an outcome. A fresher claim is left to its claimant.
   */
  readonly takeOverStaleCancellation: (input: {
    readonly id: WorkspaceReservationId;
    readonly staleBefore: Temporal.Instant;
    readonly expectedHold?: ExpectedReservationHold;
  }) => Effect.Effect<
    WorkspaceReservation | null,
    EffectDrizzleQueryError | WorkspaceReservationDetailsMalformedError
  >;
  /**
   * Prepares an order's payment retry on the hold it still carries: clears
   * its active attempt when that is still the retried one, whose payment
   * ended (failed, cancelled or expired), the hold is unexpired and held, and
   * no late payment is being recovered for it. From then on a late payment on
   * the retried attempt settles as a refund and never touches this hold.
   * Null when the order no longer matches.
   */
  readonly releaseRetriedAttempt: (input: {
    readonly id: WorkspaceReservationId;
    readonly retriedAttemptId: PaymentAttemptId;
    readonly heldUntilAfter: Temporal.Instant;
  }) => Effect.Effect<
    WorkspaceReservation | null,
    | EffectDrizzleQueryError
    | EntryPackUnavailableError
    | SqlError.SqlError
    | WorkspaceReservationDetailsMalformedError
  >;
  /**
   * Puts a new Dotypos hold on an order whose own unpaid hold was released
   * for expiry or for this retry, clearing the retried attempt as
   * `releaseRetriedAttempt` does and every trace of the cancellation. Null
   * when the order is no longer that cancelled, unpaid order of the retried
   * attempt, or a late payment is being recovered for it.
   */
  readonly attachRetryHold: (input: {
    readonly id: WorkspaceReservationId;
    readonly retriedAttemptId: PaymentAttemptId;
    readonly dotyposReservationId: DotyposReservationId;
    readonly reservationHoldExpiresAt: Temporal.Instant;
  }) => Effect.Effect<
    WorkspaceReservation | null,
    | EffectDrizzleQueryError
    | EntryPackUnavailableError
    | SqlError.SqlError
    | WorkspaceReservationDetailsMalformedError
    | WorkspaceReservationSessionTakenError
  >;
  readonly claimSupersessionCancellation: (
    id: WorkspaceReservationId
  ) => Effect.Effect<
    WorkspaceReservation | null,
    EffectDrizzleQueryError | WorkspaceReservationDetailsMalformedError
  >;
  /**
   * Claims a cancellation an administrator or the customer requested, moving
   * the reservation to `cancelling` and expiring its live access grant. An
   * operator's claim also settles the reservation's pending late-payment
   * recoveries as refunds, and fails with `LatePaymentRecoveryProcessingError`
   * while a recovery run holds one.
   */
  readonly claimRequestedCancellation: (input: {
    readonly id: WorkspaceReservationId;
    readonly expectedDotyposReservationId?: DotyposReservationId;
    readonly cause: RequestedCancellationCause;
    readonly entryPackWithdrawal?: EntryPackWithdrawalCancellation;
    readonly pendingPaymentCancellation?: {
      readonly paymentAttemptId: PaymentAttemptId;
      readonly failureCode: string;
    };
    readonly staleCancellingBefore: Temporal.Instant;
  }) => Effect.Effect<
    ClaimedReservation | null,
    | DiscountClaimError
    | EffectDrizzleQueryError
    | LatePaymentRecoveryProcessingError
    | LatePaymentRecoveryRepositoryError
    | SqlError.SqlError
    | WorkspaceReservationDetailsMalformedError
    | WorkspaceReservationStateError
  >;
  /** Records the cancellation of the claim stamped `claimedAt`. */
  readonly markCancelled: (input: {
    readonly id: WorkspaceReservationId;
    readonly claimedAt: Temporal.Instant;
    readonly cancelledAt: Temporal.Instant;
    readonly holdExpiredAt?: Temporal.Instant;
  }) => Effect.Effect<
    void,
    EffectDrizzleQueryError | SqlError.SqlError | WorkspaceReservationStateError
  >;
  /**
   * Records what a read of the Dotypos booking says about a cancellation made
   * there: the first sighting while Workspace still holds the booking stays,
   * and a booking Dotypos holds again clears it. Returns when the cancellation
   * was first seen. Workspace's own cancellations are never sightings.
   */
  readonly recordDotyposCancellation: (input: {
    readonly id: WorkspaceReservationId;
    readonly cancelled: boolean;
    readonly seenAt: Temporal.Instant;
  }) => Effect.Effect<Temporal.Instant | null, EffectDrizzleQueryError>;
  /**
   * Records a requested cancellation the claim stamped `claimedAt` completed,
   * marking its paid Nexi payment for refund: the whole payment, or `refund`'s
   * target when less is owed. A full refund that releases promotions gives
   * the payment's code, voucher and referral claims back.
   */
  readonly completeRequestedCancellation: (input: {
    readonly id: WorkspaceReservationId;
    readonly cancelledAt: Temporal.Instant;
    readonly claimedAt: Temporal.Instant;
    readonly failureCode: string | null;
    readonly refund?: RequestedCancellationRefund;
  }) => Effect.Effect<
    void,
    | DiscountClaimError
    | EffectDrizzleQueryError
    | SqlError.SqlError
    | WorkspaceReservationStateError
  >;
  /**
   * Confirms an administrator-cancelled reservation again, in the restore's
   * transaction, once Dotypos confirmed it. Applies only while the row is
   * still the cancellation the restore read (`cancelledAt`) and still meets
   * the restore predicate; returns null otherwise. Clears the cancellation
   * and, unless the customer is still owed the restoration email
   * (`isRestorationEmailOwed`), its email record. Keeps confirmation and
   * fulfillment, and moves its attempts still awaiting a refund to
   * `not_required`; refund facts stay.
   * Returns the restored row and its payment attempts as they now stand.
   * Fails with `WorkspaceReservationSessionTakenError` when another
   * reservation of its checkout session is active; the failed statement
   * aborts the caller's transaction, which must roll back.
   */
  readonly markAdministrationRestored: (input: {
    readonly audit: ReservationAuditAttempt;
    readonly id: WorkspaceReservationId;
    readonly cancelledAt: Temporal.Instant;
    readonly restoredAt: Temporal.Instant;
    /** False when staff chose not to tell the customer about the restore. */
    readonly restorationEmailOwed: boolean;
  }) => Effect.Effect<
    {
      readonly reservation: WorkspaceReservation;
      readonly paymentAttempts: readonly RestoredReservationPaymentAttempt[];
    } | null,
    | EffectDrizzleQueryError
    | WorkspaceReservationDetailsMalformedError
    | WorkspaceReservationSessionTakenError
    | SqlError.SqlError,
    WorkspaceTransaction
  >;
  /**
   * Records that the cancellation email of the cancellation at `cancelledAt`
   * was sent. False when the reservation is no longer that cancellation.
   */
  readonly recordCancellationEmailSent: (input: {
    readonly id: WorkspaceReservationId;
    readonly cancelledAt: Temporal.Instant;
    readonly sentAt: Temporal.Instant;
  }) => Effect.Effect<boolean, EffectDrizzleQueryError>;
  /**
   * Ends a restored reservation's owed restoration email, sent or declined.
   * `cancellationEmailSentAt` names the cancellation email it answers, so a
   * later cancellation's stays. False when that one was already settled.
   */
  readonly settleOwedRestorationEmail: (input: {
    readonly id: WorkspaceReservationId;
    readonly cancellationEmailSentAt: Temporal.Instant;
  }) => Effect.Effect<boolean, EffectDrizzleQueryError>;
  /**
   * When the reservation was last cancelled as a booked reservation: its
   * `reservation-cancelled` customer event records it. Null when it never
   * was. A confirmed row with one was restored, since nothing else confirms a
   * row after such a cancellation (see the implementation).
   */
  readonly findLastCancelledAt: (
    id: WorkspaceReservationId
  ) => Effect.Effect<Temporal.Instant | null, EffectDrizzleQueryError>;
  readonly completeSupersessionAndCreateDraft: (input: {
    readonly cancelledReservationId: WorkspaceReservationId;
    readonly cancelledAt: Temporal.Instant;
    readonly replacement: CreateWorkspaceReservationInput;
  }) => Effect.Effect<
    WorkspaceReservation,
    | AgentRequestMovedOnError
    | EffectDrizzleQueryError
    | SqlError.SqlError
    | WorkspaceReservationDetailsMalformedError
    | WorkspaceReservationStateError
  >;
  /** Records the failure of the claim stamped `claimedAt`. */
  readonly markCancellationFailed: (input: {
    readonly id: WorkspaceReservationId;
    readonly claimedAt: Temporal.Instant;
    readonly failureCode: string;
    readonly holdOutcome: "cancellation_owed" | "left_for_staff" | null;
  }) => Effect.Effect<
    void,
    EffectDrizzleQueryError | WorkspaceReservationStateError
  >;
  readonly markRequestedCancellationFailed: (input: {
    readonly id: WorkspaceReservationId;
    readonly claimedAt: Temporal.Instant;
    readonly failureCode: string;
  }) => Effect.Effect<
    void,
    EffectDrizzleQueryError | WorkspaceReservationStateError
  >;
  readonly recordHoldCleanupSkipped: (input: {
    readonly id: WorkspaceReservationId;
    readonly holdExpiredAt: Temporal.Instant;
  }) => Effect.Effect<
    void,
    EffectDrizzleQueryError | WorkspaceReservationStateError
  >;
  /** Records the booked customer event in the confirmation's transaction. */
  readonly markReservationConfirmed: (input: {
    readonly id: WorkspaceReservationId;
    readonly confirmedAt: Temporal.Instant;
  }) => Effect.Effect<
    void,
    EffectDrizzleQueryError | SqlError.SqlError | WorkspaceReservationStateError
  >;
  readonly selectExpiredHolds: (input: {
    readonly now: Temporal.Instant;
    readonly limit: number;
  }) => Effect.Effect<
    readonly WorkspaceReservation[],
    EffectDrizzleQueryError | WorkspaceReservationDetailsMalformedError
  >;
  /**
   * Reservations past their hold deadline still in `creating_hold`, oldest
   * first. Team Tables settle through their own claims.
   */
  readonly selectOverdueHoldCreations: (input: {
    readonly now: Temporal.Instant;
    readonly limit: number;
  }) => Effect.Effect<
    readonly WorkspaceReservation[],
    EffectDrizzleQueryError | WorkspaceReservationDetailsMalformedError
  >;
  /**
   * Holds whose cancellation failed or was interrupted and which are still
   * unreleased `failedHoldReleaseRetryAfter` past their deadline, the longest
   * untried first: each try moves its hold to the back. Leaves out a
   * cancellation staff or the customer asked for, a hold left for staff, and
   * any booking that was confirmed, or has a payment open, received or under
   * review. A row whose details can't be read is logged and passed over.
   */
  readonly selectFailedHoldReleases: (input: {
    readonly now: Temporal.Instant;
    readonly limit: number;
  }) => Effect.Effect<readonly WorkspaceReservation[], EffectDrizzleQueryError>;
  readonly selectExpiredHoldDotyposReservationIds: (input: {
    readonly now: Temporal.Instant;
  }) => Effect.Effect<readonly DotyposReservationId[], EffectDrizzleQueryError>;
  /** The provider IDs in this set that belong to Workspace Team Table orders. */
  readonly selectTeamTableDotyposReservationIds: (
    ids: readonly DotyposReservationId[]
  ) => Effect.Effect<readonly DotyposReservationId[], EffectDrizzleQueryError>;
  readonly recordAmbiguousPassDayHolds: (
    holds: readonly UnboundPassDayHold[]
  ) => Effect.Effect<void, EffectDrizzleQueryError>;
  readonly selectPendingPassDayCapacity: (input: {
    readonly first: Temporal.PlainDate;
    readonly last: Temporal.PlainDate;
  }) => Effect.Effect<
    readonly PendingPassDayCapacity[],
    EffectDrizzleQueryError
  >;
  readonly selectLocalTableCapacity: (input: {
    readonly first: Temporal.PlainDate;
    readonly last: Temporal.PlainDate;
  }) => Effect.Effect<
    readonly LocalTableCapacityClaim[],
    EffectDrizzleQueryError
  >;
  readonly hasAttachedOpenSpaceMove: (
    id: WorkspaceReservationId
  ) => Effect.Effect<boolean, EffectDrizzleQueryError>;
  /**
   * The Workspace reservations made for one Dotypos customer, oldest first,
   * as the customer may read them. Only rows whose reservation customer is
   * `dotyposCustomerId` are read: a reservation the customer's account
   * authored for another customer belongs to that customer and is excluded,
   * whoever authored a row is irrelevant, and the author is not returned.
   * Checkout keys, payment-return targets, hold and failure bookkeeping, and
   * agent identifiers are never read. Fails with `ReadLimitExceededError`,
   * returning nothing, when the customer has more than `limit` rows, and with
   * `WorkspaceReservationDetailsMalformedError` when a row's stored product
   * document is malformed.
   */
  readonly listForCustomer: (input: {
    readonly dotyposCustomerId: DotyposCustomerId;
    readonly limit: number;
  }) => Effect.Effect<
    readonly CustomerReservationRecord[],
    | EffectDrizzleQueryError
    | WorkspaceReservationDetailsMalformedError
    | ReadLimitExceededError
  >;
}

/**
 * What a customer may read about one Workspace reservation made for them:
 * its lifecycle and the product they chose. `product` is the stored product
 * document, decoded strictly.
 */
export type CustomerReservationRecord = Pick<
  WorkspaceReservationRow,
  | "id"
  | "dotyposReservationId"
  | "reservationPurpose"
  | "reservationState"
  | "paymentState"
  | "fulfillmentState"
  | "locale"
  | "reservationCreatedAt"
  | "reservationConfirmedAt"
  | "reservationCancelledAt"
  | "paidAt"
  | "fulfilledAt"
> & {
  readonly product: StoredWorkspaceReservationDetails;
};

export const ensureUpdated = (
  updated: readonly Pick<WorkspaceReservation, "id">[],
  operation: string,
  reservationId: WorkspaceReservationId,
  message: string
) =>
  updated.length > 0
    ? Effect.void
    : Effect.fail(
        new WorkspaceReservationStateError({
          operation,
          reservationId,
          message,
        })
      );

/** Who asked for a cancellation that isn't the checkout's own hold release. */
export type RequestedCancellationCause = Extract<
  ReservationCancellationCause,
  "operator" | "customer_withdrawal"
>;

/** What a requested cancellation owes back on the reservation's payment. */
export type RequestedCancellationRefund = {
  /** The exact cumulative target, including the full captured amount when specified. */
  readonly targetValue?: number | "full";
  /** Whether the payment's code, voucher and referral claims are given back. */
  readonly releasesPromotions: boolean;
};

type RequestedCancellationClaim = Parameters<
  IWorkspaceReservationRepository["claimRequestedCancellation"]
>[0];

type PendingPaymentCancellation = NonNullable<
  RequestedCancellationClaim["pendingPaymentCancellation"]
>;

/** Grant states whose door credential Igloohome may still hold. */
const liveAccessGrantStates: readonly string[] = [
  "issued",
  "uncertain",
  "provisioning",
];

const isLiveAccessGrantState = (state: string) =>
  liveAccessGrantStates.includes(state);

/**
 * Inserts the checkout attempt's first draft under the session's key, or
 * nothing when a unique index already holds the attempt or the session.
 */
const recordReservationDraft = Effect.fnUntraced(function* (
  input: CreateWorkspaceReservationDraftInput,
  checkoutSessionKey: CheckoutSessionKey
) {
  const { db } = yield* WorkspaceTransaction;
  return yield* db
    .insert(workspaceReservations)
    .values({
      id: postgresUuidV7,
      checkoutSessionKey,
      checkoutAttemptKey: input.checkoutAttemptKey,
      correlationId: postgresUuidV7,
      dotyposCustomerId: input.dotyposCustomerId,
      authorAccountId: input.authorAccountId,
      agentClientId: input.agentClientId ?? null,
      agentSelectionKey: input.agentSelectionKey ?? null,
      reservationPurpose: input.reservationPurpose,
      reservationState: "draft",
      paymentState: "not_started",
      fulfillmentState: "not_started",
      reservationDetails: yield* encode(input.reservationDetails),
      locale: input.locale,
      reservationHoldExpiresAt: input.reservationHoldExpiresAt,
      reservationContactAttends:
        input.reservationPeople?.contactAttends ?? null,
    })
    .onConflictDoNothing()
    .returning()
    .pipe(
      Effect.tap(([inserted]) =>
        inserted && input.reservationPeople
          ? recordReservationInvitees(inserted.id, input.reservationPeople)
          : Effect.void
      )
    );
});

/** Locks the reservation's access grant row, if it has one. */
const lockAccessGrantOfReservation = Effect.fnUntraced(function* (
  reservationId: WorkspaceReservationId
) {
  const { db } = yield* WorkspaceTransaction;
  return yield* db
    .select({
      id: reservationAccessGrants.id,
      state: reservationAccessGrants.state,
    })
    .from(reservationAccessGrants)
    .where(eq(reservationAccessGrants.workspaceReservationId, reservationId))
    .limit(1)
    .for("update");
});

type LockedAccessGrant = Effect.Success<
  ReturnType<typeof lockAccessGrantOfReservation>
>[number];

/** Matches a reservation still carrying `expected`, or any without one. */
const carriesExpectedHold = (expected: ExpectedReservationHold | undefined) =>
  expected &&
  and(
    eq(
      workspaceReservations.dotyposReservationId,
      expected.dotyposReservationId
    ),
    eq(
      workspaceReservations.reservationHoldExpiresAt,
      expected.reservationHoldExpiresAt
    )
  );

/**
 * The cause a requested cancellation claim records. An operator's claim
 * records the operator even when it resumes a failed or stalled release, so
 * the cancellation stands against a late payment; only a customer's withdrawal
 * it resumes keeps that cause. A withdrawal resuming another claim keeps the
 * cause that claim recorded (null when unknown).
 */
const claimedCancellationCause = (input: RequestedCancellationClaim) => {
  if (input.entryPackWithdrawal) return "customer_withdrawal" as const;
  if (input.cause === "operator") {
    return sql`case when ${workspaceReservations.cancellationCause} = 'customer_withdrawal' then ${workspaceReservations.cancellationCause} else ${input.cause} end`;
  }
  return sql`case when ${workspaceReservations.reservationState} in ('held', 'hold_expired', 'confirmed') then ${input.cause} else ${workspaceReservations.cancellationCause} end`;
};

/**
 * Moves the reservation to `cancelling` from a cancellable state or a stale
 * cancellation, cancelling its pending payment when the claim forces that.
 */
const recordRequestedCancellationClaim = Effect.fnUntraced(function* (
  input: RequestedCancellationClaim,
  now: Temporal.Instant
) {
  const { db } = yield* WorkspaceTransaction;
  const entryPackClaim =
    input.entryPackWithdrawal &&
    exists(
      db
        .select({ id: contractWithdrawals.id })
        .from(passEntryClaims)
        .innerJoin(
          contractWithdrawals,
          eq(contractWithdrawals.contractId, passEntryClaims.passId)
        )
        .where(
          and(
            eq(passEntryClaims.reservationId, input.id),
            isEntryPackClaimCancelledByWithdrawal(input.entryPackWithdrawal),
            eq(contractWithdrawals.contractKind, "entry-pack")
          )
        )
    );
  const reservationWithdrawalClaim =
    input.cause === "customer_withdrawal"
      ? or(
          eq(workspaceReservations.reservationState, "confirmed"),
          eq(workspaceReservations.cancellationCause, "customer_withdrawal")
        )
      : undefined;
  return yield* db
    .update(workspaceReservations)
    .set({
      reservationState: "cancelling",
      // A requested cancellation is never the checkout's to retry.
      cancellationCause: claimedCancellationCause(input),
      ...(input.pendingPaymentCancellation && {
        paymentState: "cancelled" as const,
        ...explainedFailureColumns(
          input.pendingPaymentCancellation.failureCode
        ),
      }),
      updatedAt: now,
    })
    .where(
      and(
        eq(workspaceReservations.id, input.id),
        input.expectedDotyposReservationId === undefined
          ? undefined
          : eq(
              workspaceReservations.dotyposReservationId,
              input.expectedDotyposReservationId
            ),
        or(
          inArray(workspaceReservations.reservationState, [
            "held",
            "hold_expired",
            "confirmed",
            "cancellation_failed",
          ]),
          and(
            eq(workspaceReservations.reservationState, "cancelling"),
            lte(workspaceReservations.updatedAt, input.staleCancellingBefore)
          )
        ),
        entryPackClaim ?? reservationWithdrawalClaim,
        input.pendingPaymentCancellation
          ? and(
              eq(workspaceReservations.paymentState, "pending"),
              eq(
                workspaceReservations.activePaymentAttemptId,
                input.pendingPaymentCancellation.paymentAttemptId
              )
            )
          : sql`${workspaceReservations.paymentState} <> 'pending'`,
        // Mirrors `getCancellationBlockingDelivery`.
        or(
          isNotNull(workspaceReservations.fulfilledAt),
          notInArray(workspaceReservations.fulfillmentState, [
            ...cancellationBlockingDeliveries[input.cause],
          ]),
          input.cause === "customer_withdrawal"
            ? and(
                eq(workspaceReservations.fulfillmentState, "processing"),
                lte(workspaceReservations.updatedAt, staleProcessingCutoff(now))
              )
            : undefined
        )
      )
    )
    .returning();
});

/**
 * Takes the referral lock that releasing a payment attempt's invitation claim
 * runs under, as every payment transition that releases one does. It ranks
 * first, so the cancellation takes it before any row lock.
 */
const lockReferralClaimRelease = Effect.fnUntraced(function* (
  reservationId: WorkspaceReservationId
) {
  const { db } = yield* WorkspaceTransaction;
  const [reservation] = yield* db
    .select({ dotyposCustomerId: workspaceReservations.dotyposCustomerId })
    .from(workspaceReservations)
    .where(eq(workspaceReservations.id, reservationId))
    .limit(1);
  if (!reservation) return;
  yield* ReferralInvitationLedger.lockFirstBooking({
    dotyposCustomerId: reservation.dotyposCustomerId,
    records: "nothing",
  });
});

/**
 * Gives back the promotions of the reservation's paid attempts after a full
 * withdrawal, under `lockReferralClaimRelease`.
 */
const releasePaidPromotions = Effect.fnUntraced(function* (
  reservationId: WorkspaceReservationId,
  releasedAt: Temporal.Instant
) {
  const { db } = yield* WorkspaceTransaction;
  const paid = yield* db
    .select({ id: paymentAttempts.id })
    .from(paymentAttempts)
    .where(
      and(
        eq(paymentAttempts.workspaceReservationId, reservationId),
        eq(paymentAttempts.state, "paid")
      )
    )
    .orderBy(paymentAttempts.id);
  for (const { id } of paid) {
    yield* releaseWithdrawnPromotions({ paymentAttemptId: id, releasedAt });
  }
});

/**
 * Cancels the reservation's active payment attempt and releases its discount
 * and referral invitation claims, under `lockReferralClaimRelease`; fails when
 * the attempt can no longer be cancelled.
 */
const cancelPendingPaymentAttempt = Effect.fnUntraced(function* (
  reservationId: WorkspaceReservationId,
  pendingPaymentCancellation: PendingPaymentCancellation,
  now: Temporal.Instant,
  waitForProviderSession: boolean
) {
  const { db } = yield* WorkspaceTransaction;
  const [attempt] = yield* db
    .update(paymentAttempts)
    .set({
      state: "cancelled",
      failureCode: pendingPaymentCancellation.failureCode,
      updatedAt: now,
    })
    .where(
      and(
        eq(paymentAttempts.id, pendingPaymentCancellation.paymentAttemptId),
        eq(paymentAttempts.workspaceReservationId, reservationId),
        inArray(
          paymentAttempts.state,
          waitForProviderSession
            ? ["pending", "cancelled"]
            : ["created", "pending", "cancelled"]
        )
      )
    )
    .returning({ id: paymentAttempts.id });
  if (!attempt) {
    return yield* new WorkspaceReservationStateError({
      operation: "workspaceReservations.claimRequestedCancellation",
      reservationId,
      message: "The active payment attempt could not be cancelled.",
    });
  }
  const release = {
    paymentAttemptId: pendingPaymentCancellation.paymentAttemptId,
    releasedAt: now,
    releaseReason: pendingPaymentCancellation.failureCode,
  };
  yield* PromotionClaims.release(release);
  yield* ReferralInvitationLedger.release(release);
});

/** The statement gave the checkout session a second active reservation. */
const isActiveSessionTaken = (error: EffectDrizzleQueryError) =>
  findViolatedConstraint(error).pipe(
    Option.exists((constraint) => constraint === activeCheckoutSessionIndex)
  );

/**
 * Expires the grant and forgets its access code. The PIN's own record keeps
 * the hours the lock still accepts it.
 */
const expireAccessGrant = Effect.fnUntraced(function* (
  grantId: LockedAccessGrant["id"],
  now: Temporal.Instant
) {
  const { db } = yield* WorkspaceTransaction;
  yield* retireCurrentAccessPin({
    grantId,
    reason: "booking_cancelled",
    retiredAt: now,
  });
  yield* db
    .update(reservationAccessGrants)
    .set({
      state: "expired",
      accessCode: null,
      updatedAt: now,
    })
    .where(eq(reservationAccessGrants.id, grantId));
});

/**
 * Moves the QR transfer that paid the attempt along with the attempt's
 * refund. Cancelling the reservation also decides a transfer whose
 * late-payment recovery stopped for a review.
 */
const updateWinningFioRefundDisposition = Effect.fnUntraced(function* (input: {
  readonly paymentAttemptId: PaymentAttemptId;
  readonly disposition: "winner" | "refund_required";
}) {
  const { db } = yield* WorkspaceTransaction;
  const requiresRefund = input.disposition === "refund_required";
  yield* db
    .update(fioPaymentSettlements)
    .set({ disposition: input.disposition })
    .where(
      and(
        eq(fioPaymentSettlements.paymentAttemptId, input.paymentAttemptId),
        inArray(
          fioPaymentSettlements.disposition,
          requiresRefund ? ["winner", "review_required"] : ["refund_required"]
        ),
        exists(
          db
            .select({ id: paymentAttempts.id })
            .from(paymentAttempts)
            .where(
              and(
                eq(paymentAttempts.id, input.paymentAttemptId),
                eq(paymentAttempts.provider, "fio"),
                eq(
                  paymentAttempts.refundState,
                  requiresRefund ? "required" : "not_required"
                ),
                eq(
                  paymentAttempts.lastProviderOperationId,
                  fioPaymentSettlements.movementId
                )
              )
            )
        )
      )
    );
});

export class WorkspaceReservationRepository extends Context.Service<
  WorkspaceReservationRepository,
  IWorkspaceReservationRepository
>()("WorkspaceReservationRepository") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const { db, transaction } = yield* WorkspaceDatabase;

      const selectLatestByAttemptKeys = (
        checkoutAttemptKeys: readonly CheckoutAttemptKey[]
      ) =>
        db
          .select()
          .from(workspaceReservations)
          .where(
            inArray(
              workspaceReservations.checkoutAttemptKey,
              checkoutAttemptKeys
            )
          )
          .orderBy(desc(workspaceReservations.createdAt))
          .limit(1);

      const selectStoredCheckoutSessionKey = (
        checkoutSessionKeys: readonly CheckoutSessionKey[]
      ) =>
        db
          .select({
            checkoutSessionKey: workspaceReservations.checkoutSessionKey,
          })
          .from(workspaceReservations)
          .where(
            inArray(
              workspaceReservations.checkoutSessionKey,
              checkoutSessionKeys
            )
          )
          .orderBy(desc(workspaceReservations.createdAt))
          .limit(1);

      const selectCurrentBySessionKey = (
        checkoutSessionKey: CheckoutSessionKey
      ) =>
        selectCurrentWorkspaceReservationBySessionKey(db, checkoutSessionKey);

      // Writers that skip the checkout-session lock can still win a unique
      // index on the draft insert: a worker from before the lock may have
      // stored this attempt, even if it is already cancelled, and supersession
      // inserts its replacement as the session's current row.
      const findDraftAfterInsertConflict = Effect.fnUntraced(function* (
        acceptedCheckoutAttemptKeys: readonly CheckoutAttemptKey[],
        checkoutSessionKey: CheckoutSessionKey
      ) {
        const [conflictingAttempt] = yield* selectLatestByAttemptKeys(
          acceptedCheckoutAttemptKeys
        );
        if (conflictingAttempt) {
          return yield* decodeWorkspaceReservation(conflictingAttempt);
        }
        const [replacement] =
          yield* selectCurrentBySessionKey(checkoutSessionKey);
        if (!replacement) {
          return yield* Effect.die(
            "Workspace reservation insert returned no row."
          );
        }
        return yield* decodeWorkspaceReservation(replacement);
      });

      const selectLatestByAgentRequest = (
        input: Pick<CreateWorkspaceReservationInput, "authorAccountId"> & {
          readonly agentSelectionKey: AgentSelectionKey;
        }
      ) =>
        db
          .select()
          .from(workspaceReservations)
          .where(
            and(
              eq(
                workspaceReservations.agentSelectionKey,
                input.agentSelectionKey
              ),
              eq(workspaceReservations.authorAccountId, input.authorAccountId)
            )
          )
          .orderBy(
            desc(workspaceReservations.createdAt),
            desc(workspaceReservations.id)
          );

      /** Keeps the draft's place in its agent request until the commit. */
      const ensureAgentRequestStands = Effect.fnUntraced(function* (
        input: CreateWorkspaceReservationInput
      ) {
        const { agentSelectionKey, agentFollowsReservationId } = input;
        if (!agentSelectionKey || agentFollowsReservationId === undefined)
          return;
        const [latest] = yield* selectLatestByAgentRequest({
          authorAccountId: input.authorAccountId,
          agentSelectionKey,
        }).limit(1);
        if (latest && latest.id !== agentFollowsReservationId) {
          return yield* new AgentRequestMovedOnError({
            reservation: yield* decodeWorkspaceReservation(latest),
          });
        }
      });

      const findById = (id: WorkspaceReservationId) =>
        findWorkspaceReservationByIdWithDatabase(id, db);

      const isBookingRunning = (id: WorkspaceReservationId) =>
        isWorkspaceBookingRunningWithDatabase(id, db);

      const selectReservationWithdrawal = (id: WorkspaceReservationId) =>
        db
          .select({ id: contractWithdrawals.id })
          .from(contractWithdrawals)
          .where(
            and(
              eq(contractWithdrawals.contractKind, "reservation"),
              eq(contractWithdrawals.contractId, id)
            )
          )
          .limit(1);

      const claimRequestedCancellation = Effect.fn(
        "workspaceReservations.claimRequestedCancellation"
      )(function* (
        input: Parameters<
          IWorkspaceReservationRepository["claimRequestedCancellation"]
        >[0]
      ) {
        const claim = transaction(
          Effect.gen(function* () {
            const now = Temporal.Now.instant();
            const operatorCancellation = input.cause === "operator";
            if (input.pendingPaymentCancellation || operatorCancellation) {
              yield* lockReferralClaimRelease(input.id);
            }
            // An operator's cancellation stands against a late payment: it
            // refunds the pending recoveries and waits for one a run holds.
            // Their rows lock before the reservation's, as settlement's do.
            const pendingRecoveries = operatorCancellation
              ? yield* lockRecoveriesForCancellation(input.id)
              : [];
            const [grant] = yield* lockAccessGrantOfReservation(input.id);
            // Lock before checking the ledger so a withdrawal committing
            // during the lock wait is visible to the next statement.
            const [before] = yield* db
              .select({ state: workspaceReservations.reservationState })
              .from(workspaceReservations)
              .where(eq(workspaceReservations.id, input.id))
              .for("update");
            if (!before) return null;
            if (operatorCancellation) {
              const [withdrawal] = yield* selectReservationWithdrawal(input.id);
              if (withdrawal) return null;
            }
            const [claimed] = yield* recordRequestedCancellationClaim(
              input,
              now
            );
            if (!claimed) return null;

            if (input.pendingPaymentCancellation) {
              yield* cancelPendingPaymentAttempt(
                input.id,
                input.pendingPaymentCancellation,
                now,
                input.entryPackWithdrawal !== undefined
              );
            }
            const settledRecoveries = pendingRecoveries.length > 0;
            if (settledRecoveries) {
              yield* refundRecoveriesForCancellation(pendingRecoveries, now);
            }

            if (grant && isLiveAccessGrantState(grant.state)) {
              yield* expireAccessGrant(grant.id, now);
            }
            const withStateBefore = (reservation: WorkspaceReservation) => ({
              ...reservation,
              stateBeforeClaim: before.state,
            });
            if (!settledRecoveries) {
              return withStateBefore(
                yield* decodeWorkspaceReservation(claimed)
              );
            }
            // A refund settled on the active attempt records the payment on
            // the claimed row, so return the row as it now stands.
            const [current] = yield* db
              .select()
              .from(workspaceReservations)
              .where(eq(workspaceReservations.id, claimed.id))
              .limit(1);
            if (!current) {
              return yield* Effect.die(
                "The claimed reservation disappeared inside its claim."
              );
            }
            return withStateBefore(yield* decodeWorkspaceReservation(current));
          })
        );
        return yield* claim;
      });

      const completeRequestedCancellation = Effect.fn(
        "workspaceReservations.completeRequestedCancellation"
      )(function* (
        input: Parameters<
          IWorkspaceReservationRepository["completeRequestedCancellation"]
        >[0]
      ) {
        const cancellation = transaction(
          Effect.gen(function* () {
            if (input.refund?.releasesPromotions) {
              yield* lockReferralClaimRelease(input.id);
            }
            const updatedAt = Temporal.Now.instant();
            const updated = yield* db
              .update(workspaceReservations)
              .set({
                reservationState: "cancelled",
                reservationCancelledAt: input.cancelledAt,
                // An earlier cancellation's, kept by its restore.
                cancellationEmailSentAt: null,
                ...explainedFailureColumns(input.failureCode),
                updatedAt,
              })
              .where(
                and(
                  eq(workspaceReservations.id, input.id),
                  eq(workspaceReservations.reservationState, "cancelling"),
                  eq(workspaceReservations.updatedAt, input.claimedAt)
                )
              )
              .returning({
                id: workspaceReservations.id,
                activePaymentAttemptId:
                  workspaceReservations.activePaymentAttemptId,
                reservationContactAttends:
                  workspaceReservations.reservationContactAttends,
                paymentState: workspaceReservations.paymentState,
                dotyposCustomerId: workspaceReservations.dotyposCustomerId,
                reservationConfirmedAt:
                  workspaceReservations.reservationConfirmedAt,
              });
            yield* ensureUpdated(
              updated,
              "workspaceReservations.completeRequestedCancellation",
              input.id,
              "Only a reservation still cancelling under the claim can be marked cancelled."
            );
            const [cancelled] = updated;
            if (
              cancelled?.paymentState === "not_started" ||
              cancelled?.paymentState === "failed" ||
              cancelled?.paymentState === "expired"
            ) {
              yield* releaseReservedEntryPackClaim(input.id);
            }
            // Only a booked reservation's cancellation is a customer event;
            // an unconfirmed one was never booked.
            if (cancelled?.reservationConfirmedAt) {
              if (cancelled.reservationContactAttends !== null) {
                yield* recordReservationInviteeNotices({
                  reservationId: input.id,
                  kind: "cancellation",
                  occurredAt: input.cancelledAt,
                });
              }
              yield* recordCustomerEvent({
                kind: "reservation-cancelled",
                occurredAt: input.cancelledAt,
                dotyposCustomerId: cancelled.dotyposCustomerId,
                workspaceReservationId: input.id,
              });
            }
            const target =
              input.refund?.targetValue === "full"
                ? paymentAttempts.amountValue
                : input.refund?.targetValue;
            const activeAttempt = cancelled?.activePaymentAttemptId;
            const paidProviderAttempts = and(
              eq(paymentAttempts.workspaceReservationId, input.id),
              ne(paymentAttempts.provider, "internal"),
              eq(paymentAttempts.state, "paid")
            );
            if (target !== undefined && activeAttempt) {
              // The provider may have already recorded a refund.
              // Preserve those facts and leave the amount still owed open.
              yield* db
                .update(paymentAttempts)
                .set({
                  refundState: sql`case when ${paymentAttempts.refundedAmountValue} >= ${target} then 'refunded' else 'required' end`,
                  refundTargetValue: target,
                  updatedAt,
                })
                .where(
                  and(
                    paidProviderAttempts,
                    eq(paymentAttempts.id, activeAttempt),
                    input.refund?.targetValue === "full"
                      ? gt(paymentAttempts.amountValue, 0)
                      : undefined
                  )
                );
            } else if (input.refund === undefined) {
              yield* db
                .update(paymentAttempts)
                .set({ refundState: "required", updatedAt })
                .where(
                  and(
                    paidProviderAttempts,
                    eq(paymentAttempts.refundState, "not_required")
                  )
                );
            }
            if (activeAttempt) {
              yield* updateWinningFioRefundDisposition({
                paymentAttemptId: activeAttempt,
                disposition: "refund_required",
              });
            }
            if (input.refund?.releasesPromotions) {
              yield* releasePaidPromotions(input.id, input.cancelledAt);
            }
          })
        );
        yield* cancellation;
      });

      const markRequestedCancellationFailed = Effect.fn(
        "workspaceReservations.markRequestedCancellationFailed"
      )(function* (
        input: Parameters<
          IWorkspaceReservationRepository["markRequestedCancellationFailed"]
        >[0]
      ) {
        const updated = yield* db
          .update(workspaceReservations)
          .set({
            reservationState: "cancellation_failed",
            ...explainedFailureColumns(input.failureCode),
            updatedAt: Temporal.Now.instant(),
          })
          .where(
            and(
              eq(workspaceReservations.id, input.id),
              eq(workspaceReservations.reservationState, "cancelling"),
              eq(workspaceReservations.updatedAt, input.claimedAt)
            )
          )
          .returning({ id: workspaceReservations.id });
        yield* ensureUpdated(
          updated,
          "workspaceReservations.markRequestedCancellationFailed",
          input.id,
          "Workspace reservation was not being cancelled."
        );
      });

      return {
        createDraft: Effect.fn("workspaceReservations.createDraft")(
          function* (input) {
            return yield* transaction(
              Effect.gen(function* () {
                if (input.agentSelectionKey) {
                  yield* WorkspaceLocks.agentBookingRequest(
                    input.agentSelectionKey
                  );
                }
                yield* WorkspaceLocks.checkoutSession(
                  input.checkoutSessionLockKey
                );

                const [existingAttempt] = yield* selectLatestByAttemptKeys(
                  input.acceptedCheckoutAttemptKeys
                );
                if (existingAttempt) {
                  return yield* decodeWorkspaceReservation(existingAttempt);
                }

                const [storedSession] = yield* selectStoredCheckoutSessionKey(
                  input.acceptedCheckoutSessionKeys
                );
                const checkoutSessionKey =
                  storedSession?.checkoutSessionKey ?? input.checkoutSessionKey;

                const [currentSessionRow] =
                  yield* selectCurrentBySessionKey(checkoutSessionKey);
                if (currentSessionRow) {
                  return yield* decodeWorkspaceReservation(currentSessionRow);
                }

                yield* ensureAgentRequestStands(input);
                const [inserted] = yield* recordReservationDraft(
                  input,
                  checkoutSessionKey
                );
                if (inserted) {
                  return yield* decodeWorkspaceReservation(inserted);
                }

                return yield* findDraftAfterInsertConflict(
                  input.acceptedCheckoutAttemptKeys,
                  checkoutSessionKey
                );
              })
            );
          },
          (effect, input) =>
            effect.pipe(
              Effect.annotateLogs({
                checkoutSessionKey: input.checkoutSessionKey,
                checkoutAttemptKey: input.checkoutAttemptKey,
                dotyposCustomerId: input.dotyposCustomerId,
              })
            )
        ),
        findById,
        isBookingRunning,
        isAccessUpdateFailed: Effect.fn(
          "workspaceReservations.isAccessUpdateFailed"
        )(function* (id) {
          const [failed] = yield* db
            .select({ id: workspaceReservations.id })
            .from(workspaceReservations)
            .where(
              and(eq(workspaceReservations.id, id), accessUpdateFailedCondition)
            )
            .limit(1)
            .pipe(retryDatabaseRead);
          return failed !== undefined;
        }),
        findWithdrawn: (ids) =>
          findWithdrawnReservationsWithDatabase(ids, db).pipe(
            retryDatabaseRead
          ),
        isWithdrawn: (id) =>
          isWorkspaceReservationWithdrawnWithDatabase(id, db).pipe(
            retryDatabaseRead
          ),
        findByAttemptKeys: Effect.fn("workspaceReservations.findByAttemptKeys")(
          function* (checkoutAttemptKeys) {
            const [reservation] =
              yield* selectLatestByAttemptKeys(checkoutAttemptKeys);
            return yield* decodeOptionalWorkspaceReservation(reservation);
          },
          (effect, checkoutAttemptKeys) =>
            effect.pipe(
              Effect.annotateLogs({
                checkoutAttemptKey: checkoutAttemptKeys[0],
              })
            )
        ),
        findStoredCheckoutSessionKey: Effect.fn(
          "workspaceReservations.findStoredCheckoutSessionKey"
        )(
          function* (checkoutSessionKeys) {
            const [reservation] =
              yield* selectStoredCheckoutSessionKey(checkoutSessionKeys);
            return reservation?.checkoutSessionKey ?? null;
          },
          (effect, checkoutSessionKeys) =>
            effect.pipe(
              Effect.annotateLogs({
                checkoutSessionKey: checkoutSessionKeys[0],
              })
            )
        ),
        findLatestByCheckoutSessionKey: Effect.fn(
          "workspaceReservations.findLatestByCheckoutSessionKey"
        )(function* (checkoutSessionKey) {
          const [reservation] = yield* db
            .select()
            .from(workspaceReservations)
            .where(
              eq(workspaceReservations.checkoutSessionKey, checkoutSessionKey)
            )
            .orderBy(
              desc(workspaceReservations.createdAt),
              desc(workspaceReservations.id)
            )
            .limit(1);
          return yield* decodeOptionalWorkspaceReservation(reservation);
        }),
        findLatestByAgentSelectionKey: Effect.fn(
          "workspaceReservations.findLatestByAgentSelectionKey"
        )(function* (input) {
          const rows = yield* selectLatestByAgentRequest(input).limit(2);
          return yield* Effect.forEach(rows, decodeWorkspaceReservation);
        }),
        findSupersedableByAgentClient: Effect.fn(
          "workspaceReservations.findSupersedableByAgentClient"
        )(function* (input) {
          const rows = yield* db
            .select()
            .from(workspaceReservations)
            .where(
              and(
                eq(
                  workspaceReservations.authorAccountId,
                  input.authorAccountId
                ),
                eq(workspaceReservations.agentClientId, input.agentClientId),
                isSupersedableRow
              )
            )
            .orderBy(
              desc(workspaceReservations.createdAt),
              desc(workspaceReservations.id)
            );
          return yield* Effect.forEach(rows, decodeWorkspaceReservation);
        }),
        findLiveBookingsOfAuthor: Effect.fn(
          "workspaceReservations.findLiveBookingsOfAuthor"
        )(function* (input) {
          const rows = yield* db
            .select({
              id: workspaceReservations.id,
              dotyposReservationId: workspaceReservations.dotyposReservationId,
            })
            .from(workspaceReservations)
            .where(
              and(
                eq(
                  workspaceReservations.authorAccountId,
                  input.authorAccountId
                ),
                isNull(workspaceReservations.passId),
                isNotNull(workspaceReservations.dotyposReservationId),
                sql`${workspaceReservations.reservationDetails}->>'kind' = ${input.kind}`,
                isLiveBookingRow
              )
            )
            .orderBy(desc(workspaceReservations.id));
          return rows.flatMap(({ id, dotyposReservationId }) =>
            dotyposReservationId ? [{ id, dotyposReservationId }] : []
          );
        }),
        findCurrentByCheckoutSessionKey: Effect.fn(
          "workspaceReservations.findCurrentByCheckoutSessionKey"
        )(
          function* (checkoutSessionKey) {
            const [reservation] =
              yield* selectCurrentBySessionKey(checkoutSessionKey);
            return yield* decodeOptionalWorkspaceReservation(reservation);
          },
          (effect, checkoutSessionKey) =>
            effect.pipe(Effect.annotateLogs({ checkoutSessionKey }))
        ),
        updateReservationDetails: Effect.fn(
          "workspaceReservations.updateReservationDetails"
        )(function* (input) {
          const updated = yield* db
            .update(workspaceReservations)
            .set({
              reservationDetails: yield* encode(input.reservationDetails),
              locale: input.locale,
              updatedAt: Temporal.Now.instant(),
            })
            .where(
              and(
                eq(workspaceReservations.id, input.id),
                inArray(workspaceReservations.reservationState, [
                  "draft",
                  "held",
                ])
              )
            )
            .returning();
          if (!updated[0]) {
            return yield* new WorkspaceReservationStateError({
              operation: "workspaceReservations.updateReservationDetails",
              reservationId: input.id,
              message:
                "Only draft or held reservations can refresh reservation details.",
            });
          }
          return yield* decodeWorkspaceReservation(updated[0]);
        }),
        // A navigation preference, not reservation state: it leaves
        // `updatedAt`, which sweeps and status ordering read, untouched.
        recordPaymentReturnTarget: Effect.fn(
          "workspaceReservations.recordPaymentReturnTarget"
        )(
          function* (input) {
            const paymentReturnTarget = input.paymentReturnTarget ?? null;
            yield* db
              .update(workspaceReservations)
              .set({ paymentReturnTarget })
              .where(
                and(
                  eq(workspaceReservations.id, input.id),
                  sql`${workspaceReservations.paymentReturnTarget} is distinct from ${paymentReturnTarget}`
                )
              );
          },
          (effect, input) =>
            effect.pipe(Effect.annotateLogs({ reservationId: input.id }))
        ),
        findPaymentReturnTarget: Effect.fn(
          "workspaceReservations.findPaymentReturnTarget"
        )(
          function* (id) {
            const [reservation] = yield* db
              .select({
                paymentReturnTarget: workspaceReservations.paymentReturnTarget,
              })
              .from(workspaceReservations)
              .where(eq(workspaceReservations.id, id))
              .limit(1)
              .pipe(retryDatabaseRead);
            return reservation?.paymentReturnTarget ?? undefined;
          },
          (effect, reservationId) =>
            effect.pipe(Effect.annotateLogs({ reservationId }))
        ),
        findEntryPackClaim: (id) => findReservationEntryClaim(db, id),
        checkEntryPackAvailable: (id, entryPack) =>
          transaction(checkEntryPackClaim(id, entryPack)),
        checkReleasedEntryPackAvailable: (id) =>
          transaction(checkReleasedEntryPackClaim(id)),
        claimHoldCreation: Effect.fn("workspaceReservations.claimHoldCreation")(
          function* (id) {
            const updated = yield* db
              .update(workspaceReservations)
              .set({
                reservationState: "creating_hold",
                updatedAt: Temporal.Now.instant(),
              })
              .where(
                and(
                  eq(workspaceReservations.id, id),
                  eq(workspaceReservations.reservationState, "draft")
                )
              )
              .returning({ claimedAt: workspaceReservations.updatedAt });
            return updated[0]?.claimedAt ?? null;
          },
          (effect, reservationId) =>
            effect.pipe(Effect.annotateLogs({ reservationId }))
        ),
        releaseHoldCreation: Effect.fn(
          "workspaceReservations.releaseHoldCreation"
        )(function* ({ id, claimedAt, holdOutcome }) {
          const updated = yield* db
            .update(workspaceReservations)
            .set({
              reservationState: "draft",
              ...(holdOutcome && holdOutcomeColumns(holdOutcome)),
              updatedAt: Temporal.Now.instant(),
            })
            .where(
              and(
                eq(workspaceReservations.id, id),
                eq(workspaceReservations.reservationState, "creating_hold"),
                eq(workspaceReservations.updatedAt, claimedAt),
                sql`${workspaceReservations.dotyposReservationId} is null`
              )
            )
            .returning({ id: workspaceReservations.id });
          yield* ensureUpdated(
            updated,
            "workspaceReservations.releaseHoldCreation",
            id,
            "Only the claimant can release an unattached creating_hold reservation."
          );
        }),
        markHoldCreationUnconfirmed: Effect.fn(
          "workspaceReservations.markHoldCreationUnconfirmed"
        )(function* (input) {
          const updated = yield* db
            .update(workspaceReservations)
            .set({
              ...holdOutcomeColumns("unconfirmed"),
              reservationHoldExpiresAt: input.reservationHoldExpiresAt,
              updatedAt: Temporal.Now.instant(),
            })
            .where(
              and(
                eq(workspaceReservations.id, input.id),
                eq(workspaceReservations.reservationState, "creating_hold"),
                eq(workspaceReservations.updatedAt, input.claimedAt),
                isNull(workspaceReservations.dotyposReservationId)
              )
            )
            .returning({ id: workspaceReservations.id });
          return updated.length > 0;
        }),
        replaceHoldCreation: Effect.fn(
          "workspaceReservations.replaceHoldCreation"
        )(function* (input) {
          const updated = yield* db
            .update(workspaceReservations)
            .set({
              ...holdOutcomeColumns("replaced"),
              updatedAt: Temporal.Now.instant(),
            })
            .where(
              and(
                eq(workspaceReservations.id, input.id),
                eq(workspaceReservations.reservationState, "creating_hold"),
                eq(workspaceReservations.updatedAt, input.attemptedAt),
                isNull(workspaceReservations.dotyposReservationId)
              )
            )
            .returning({ id: workspaceReservations.id });
          return updated.length > 0;
        }),
        replaceDraft: Effect.fn("workspaceReservations.replaceDraft")(
          function* (id) {
            const { db } = yield* WorkspaceTransaction;
            const now = Temporal.Now.instant();
            const [replaced] = yield* db
              .update(workspaceReservations)
              .set({
                reservationState: "hold_expired",
                ...replacedDraftColumns,
                reservationHoldExpiredAt: now,
                updatedAt: now,
              })
              .where(
                and(
                  eq(workspaceReservations.id, id),
                  eq(workspaceReservations.reservationState, "draft")
                )
              )
              .returning({ id: workspaceReservations.id });
            // The replaced draft never books anyone; its people go with it.
            if (replaced) yield* deleteReservationInvitees(id);
          },
          transaction
        ),
        expireHoldCreation: Effect.fn(
          "workspaceReservations.expireHoldCreation"
        )(function* (input) {
          yield* db
            .update(workspaceReservations)
            .set({
              reservationState: "hold_expired",
              ...holdOutcomeColumns("unconfirmed"),
              reservationHoldExpiredAt: input.expiredAt,
              updatedAt: Temporal.Now.instant(),
            })
            .where(
              and(
                eq(workspaceReservations.id, input.id),
                eq(workspaceReservations.reservationState, "creating_hold"),
                isNull(workspaceReservations.dotyposReservationId),
                eq(workspaceReservations.updatedAt, input.attemptedAt)
              )
            );
        }),
        attachHold: Effect.fn("workspaceReservations.attachHold")(
          function* (input) {
            const { entryPack } = input;
            const attach = db
              .update(workspaceReservations)
              .set({
                dotyposReservationId: input.dotyposReservationId,
                reservationState: "held",
                reservationCreatedAt: input.reservationCreatedAt,
                reservationHoldExpiresAt: input.reservationHoldExpiresAt,
                ...explainedFailureColumns(null),
                updatedAt: Temporal.Now.instant(),
              })
              .where(
                and(
                  eq(workspaceReservations.id, input.id),
                  eq(workspaceReservations.reservationState, "creating_hold"),
                  input.claimedAt &&
                    eq(workspaceReservations.updatedAt, input.claimedAt),
                  entryPack &&
                    eq(
                      workspaceReservations.authorAccountId,
                      entryPack.holderAccountId
                    )
                )
              )
              .returning({ id: workspaceReservations.id })
              .pipe(
                Effect.flatMap((updated) =>
                  ensureUpdated(
                    updated,
                    "workspaceReservations.attachHold",
                    input.id,
                    "Only creating_hold reservations can attach a Dotypos hold."
                  )
                )
              );
            if (!entryPack) return yield* attach;
            return yield* transaction(
              attach.pipe(
                Effect.andThen(reserveEntryPackClaim(input.id, entryPack))
              )
            );
          }
        ),
        markAttachFailedCancellationRequired: Effect.fn(
          "workspaceReservations.markAttachFailedCancellationRequired"
        )(function* (input) {
          const updated = yield* db
            .update(workspaceReservations)
            .set({
              dotyposReservationId: input.dotyposReservationId,
              reservationCreatedAt: input.reservationCreatedAt,
              reservationState: "cancellation_failed",
              failureCode: input.failureCode,
              holdOutcome: input.holdOutcome,
              updatedAt: Temporal.Now.instant(),
            })
            .where(
              and(
                eq(workspaceReservations.id, input.id),
                eq(workspaceReservations.reservationState, "creating_hold"),
                input.claimedAt &&
                  eq(workspaceReservations.updatedAt, input.claimedAt)
              )
            )
            .returning({
              id: workspaceReservations.id,
              holdExpiresAt: workspaceReservations.reservationHoldExpiresAt,
            });
          const [row] = updated;
          if (row === undefined) {
            return yield* new WorkspaceReservationStateError({
              operation:
                "workspaceReservations.markAttachFailedCancellationRequired",
              reservationId: input.id,
              message:
                "Only creating_hold reservations can record attach-cancel recovery.",
            });
          }
          return row.holdExpiresAt;
        }),
        claimCancellation: Effect.fn("workspaceReservations.claimCancellation")(
          function* (input) {
            const [claimed] = yield* db
              .update(workspaceReservations)
              .set({
                reservationState: "cancelling",
                cancellationCause: sql`case when ${workspaceReservations.reservationState} in ('held', 'hold_expired') then ${input.cause} else ${workspaceReservations.cancellationCause} end`,
                updatedAt: Temporal.Now.instant(),
              })
              .where(
                and(
                  eq(workspaceReservations.id, input.id),
                  inArray(workspaceReservations.reservationState, [
                    "held",
                    "hold_expired",
                    "cancellation_failed",
                  ]),
                  sql`${workspaceReservations.paymentState} <> 'paid'`,
                  sql`${workspaceReservations.reservationState} <> 'confirmed'`,
                  input.cause === "hold_expired"
                    ? or(
                        ne(workspaceReservations.paymentState, "pending"),
                        notExists(
                          db
                            .select({ id: passEntryClaims.reservationId })
                            .from(passEntryClaims)
                            .where(
                              eq(
                                passEntryClaims.reservationId,
                                workspaceReservations.id
                              )
                            )
                        )
                      )
                    : undefined,
                  // A retry releases only the hold of a payment that ended,
                  // never one a payment admitted meanwhile is using.
                  input.cause === "payment_retry"
                    ? inArray(
                        workspaceReservations.paymentState,
                        endedUnpaidPaymentStates
                      )
                    : undefined,
                  carriesExpectedHold(input.expectedHold)
                )
              )
              .returning();
            return yield* decodeOptionalWorkspaceReservation(claimed);
          }
        ),
        takeOverStaleCancellation: Effect.fn(
          "workspaceReservations.takeOverStaleCancellation"
        )(function* (input) {
          const [claimed] = yield* db
            .update(workspaceReservations)
            .set({ updatedAt: Temporal.Now.instant() })
            .where(
              and(
                eq(workspaceReservations.id, input.id),
                eq(workspaceReservations.reservationState, "cancelling"),
                lte(workspaceReservations.updatedAt, input.staleBefore),
                sql`${workspaceReservations.paymentState} <> 'paid'`,
                carriesExpectedHold(input.expectedHold)
              )
            )
            .returning();
          return yield* decodeOptionalWorkspaceReservation(claimed);
        }),
        releaseRetriedAttempt: Effect.fn(
          "workspaceReservations.releaseRetriedAttempt"
        )(function* (input) {
          const [released] = yield* db
            .update(workspaceReservations)
            .set({
              activePaymentAttemptId: null,
              updatedAt: Temporal.Now.instant(),
            })
            .where(
              and(
                eq(workspaceReservations.id, input.id),
                eq(workspaceReservations.reservationState, "held"),
                gt(
                  workspaceReservations.reservationHoldExpiresAt,
                  input.heldUntilAfter
                ),
                retriedAttemptEnded(db, input.retriedAttemptId)
              )
            )
            .returning();
          if (released) yield* reserveReleasedEntryPackClaim(input.id);
          return yield* decodeOptionalWorkspaceReservation(released);
        }, transaction),
        attachRetryHold: Effect.fn("workspaceReservations.attachRetryHold")(
          function* (input) {
            const [attached] = yield* db
              .update(workspaceReservations)
              .set({
                reservationState: "held",
                dotyposReservationId: input.dotyposReservationId,
                reservationHoldExpiresAt: input.reservationHoldExpiresAt,
                reservationHoldExpiredAt: null,
                reservationCancelledAt: null,
                cancellationCause: null,
                dotyposCancellationSeenAt: null,
                ...explainedFailureColumns(null),
                activePaymentAttemptId: null,
                updatedAt: Temporal.Now.instant(),
              })
              .where(
                and(
                  eq(workspaceReservations.id, input.id),
                  eq(workspaceReservations.reservationState, "cancelled"),
                  inArray(workspaceReservations.cancellationCause, [
                    ...retryReacquirableCancellationCauses,
                  ]),
                  retriedAttemptEnded(db, input.retriedAttemptId)
                )
              )
              .returning();
            if (attached) yield* reserveReleasedEntryPackClaim(input.id);
            return yield* decodeOptionalWorkspaceReservation(attached);
          },
          transaction,
          (effect, input) =>
            effect.pipe(
              Effect.catchIf(
                (cause) =>
                  cause._tag === "EffectDrizzleQueryError" &&
                  isActiveSessionTaken(cause),
                () =>
                  new WorkspaceReservationSessionTakenError({
                    reservationId: input.id,
                    message:
                      "The checkout session already has an active reservation.",
                  })
              )
            )
        ),
        claimSupersessionCancellation: Effect.fn(
          "workspaceReservations.claimSupersessionCancellation"
        )(function* (id) {
          const [claimed] = yield* db
            .update(workspaceReservations)
            .set({
              reservationState: "cancelling",
              cancellationCause: "checkout_superseded",
              updatedAt: Temporal.Now.instant(),
            })
            .where(and(eq(workspaceReservations.id, id), isSupersedableRow))
            .returning();
          return yield* decodeOptionalWorkspaceReservation(claimed);
        }),
        claimRequestedCancellation,
        markCancelled: Effect.fn("workspaceReservations.markCancelled")(
          function* (input) {
            const updated = yield* db
              .update(workspaceReservations)
              .set({
                reservationState: "cancelled",
                reservationCancelledAt: input.cancelledAt,
                reservationHoldExpiredAt: input.holdExpiredAt,
                updatedAt: Temporal.Now.instant(),
              })
              .where(
                and(
                  eq(workspaceReservations.id, input.id),
                  eq(workspaceReservations.reservationState, "cancelling"),
                  eq(workspaceReservations.updatedAt, input.claimedAt),
                  sql`${workspaceReservations.paymentState} <> 'paid'`,
                  sql`${workspaceReservations.reservationConfirmedAt} is null`
                )
              )
              .returning({
                id: workspaceReservations.id,
                paymentState: workspaceReservations.paymentState,
              });
            yield* ensureUpdated(
              updated,
              "workspaceReservations.markCancelled",
              input.id,
              "Only an unpaid reservation still cancelling under the claim can be marked cancelled."
            );
            if (updated[0]?.paymentState !== "pending") {
              yield* releaseReservedEntryPackClaim(input.id);
            }
          },
          transaction
        ),
        completeRequestedCancellation,
        recordDotyposCancellation: Effect.fn(
          "workspaceReservations.recordDotyposCancellation"
        )(function* ({ cancelled, id, seenAt }) {
          yield* db
            .update(workspaceReservations)
            .set({ dotyposCancellationSeenAt: cancelled ? seenAt : null })
            .where(
              and(
                eq(workspaceReservations.id, id),
                cancelled
                  ? and(
                      isNull(workspaceReservations.dotyposCancellationSeenAt),
                      isNull(workspaceReservations.passId),
                      inArray(
                        workspaceReservations.reservationState,
                        dotyposWatchedReservationStates
                      )
                    )
                  : isNotNull(workspaceReservations.dotyposCancellationSeenAt)
              )
            );
          const [row] = yield* db
            .select({ seenAt: workspaceReservations.dotyposCancellationSeenAt })
            .from(workspaceReservations)
            .where(eq(workspaceReservations.id, id));
          return row?.seenAt ?? null;
        }),
        completeSupersessionAndCreateDraft: Effect.fn(
          "workspaceReservations.completeSupersessionAndCreateDraft"
        )(function* (input) {
          const supersession = transaction(
            Effect.gen(function* () {
              if (input.replacement.agentSelectionKey) {
                yield* WorkspaceLocks.agentBookingRequest(
                  input.replacement.agentSelectionKey
                );
              }
              yield* ensureAgentRequestStands(input.replacement);
              const [cancelled] = yield* db
                .update(workspaceReservations)
                .set({
                  reservationState: "cancelled",
                  reservationCancelledAt: input.cancelledAt,
                  updatedAt: input.cancelledAt,
                })
                .where(
                  and(
                    eq(workspaceReservations.id, input.cancelledReservationId),
                    eq(workspaceReservations.reservationState, "cancelling"),
                    sql`${workspaceReservations.paymentState} <> 'pending'`,
                    sql`${workspaceReservations.paymentState} <> 'paid'`,
                    sql`${workspaceReservations.reservationConfirmedAt} is null`
                  )
                )
                .returning({ id: workspaceReservations.id });

              if (!cancelled) {
                return yield* new WorkspaceReservationStateError({
                  operation:
                    "workspaceReservations.completeSupersessionAndCreateDraft",
                  reservationId: input.cancelledReservationId,
                  message:
                    "Only an unpaid supersession cancellation can create its replacement.",
                });
              }
              yield* releaseReservedEntryPackClaim(
                input.cancelledReservationId
              );

              const [replacement] = yield* db
                .insert(workspaceReservations)
                .values({
                  id: postgresUuidV7,
                  checkoutSessionKey: input.replacement.checkoutSessionKey,
                  checkoutAttemptKey: input.replacement.checkoutAttemptKey,
                  correlationId: postgresUuidV7,
                  dotyposCustomerId: input.replacement.dotyposCustomerId,
                  authorAccountId: input.replacement.authorAccountId,
                  agentClientId: input.replacement.agentClientId ?? null,
                  agentSelectionKey:
                    input.replacement.agentSelectionKey ?? null,
                  reservationPurpose: input.replacement.reservationPurpose,
                  reservationState: "draft",
                  paymentState: "not_started",
                  fulfillmentState: "not_started",
                  reservationDetails: yield* encode(
                    input.replacement.reservationDetails
                  ),
                  locale: input.replacement.locale,
                  reservationHoldExpiresAt:
                    input.replacement.reservationHoldExpiresAt,
                  reservationContactAttends:
                    input.replacement.reservationPeople?.contactAttends ?? null,
                })
                .returning();

              if (!replacement) {
                return yield* Effect.die(
                  "Workspace replacement reservation insert returned no row."
                );
              }

              // The superseded draft never books anyone; its people go with
              // it, and the replacement records its own.
              yield* deleteReservationInvitees(input.cancelledReservationId);
              if (input.replacement.reservationPeople) {
                yield* recordReservationInvitees(
                  replacement.id,
                  input.replacement.reservationPeople
                );
              }

              return replacement;
            })
          );

          return yield* supersession.pipe(
            Effect.flatMap(decodeWorkspaceReservation)
          );
        }),
        markCancellationFailed: Effect.fn(
          "workspaceReservations.markCancellationFailed"
        )(function* (input) {
          const updated = yield* db
            .update(workspaceReservations)
            .set({
              reservationState: "cancellation_failed",
              failureCode: input.failureCode,
              holdOutcome: input.holdOutcome,
              updatedAt: Temporal.Now.instant(),
            })
            .where(
              and(
                eq(workspaceReservations.id, input.id),
                eq(workspaceReservations.reservationState, "cancelling"),
                eq(workspaceReservations.updatedAt, input.claimedAt),
                sql`${workspaceReservations.paymentState} <> 'paid'`
              )
            )
            .returning({ id: workspaceReservations.id });
          yield* ensureUpdated(
            updated,
            "workspaceReservations.markCancellationFailed",
            input.id,
            "Only an unpaid reservation still cancelling under the claim can be marked failed."
          );
        }),
        markAdministrationRestored: Effect.fn(
          "workspaceReservations.markAdministrationRestored"
        )(
          function* (input) {
            const { db } = yield* WorkspaceTransaction;
            const [restored] = yield* db
              .update(workspaceReservations)
              .set({
                reservationState: "confirmed",
                reservationCancelledAt: null,
                cancellationCause: null,
                ...(!input.restorationEmailOwed && {
                  cancellationEmailSentAt: null,
                }),
                dotyposCancellationSeenAt: null,
                updatedAt: input.restoredAt,
              })
              .where(
                and(
                  eq(workspaceReservations.id, input.id),
                  eq(workspaceReservations.reservationState, "cancelled"),
                  eq(
                    workspaceReservations.reservationCancelledAt,
                    input.cancelledAt
                  ),
                  or(
                    isNull(workspaceReservations.cancellationCause),
                    eq(workspaceReservations.cancellationCause, "operator")
                  ),
                  eq(workspaceReservations.paymentState, "paid"),
                  isNotNull(workspaceReservations.reservationConfirmedAt),
                  isNull(workspaceReservations.reservationHoldExpiredAt),
                  isNull(workspaceReservations.failureCode),
                  sql`trim(${workspaceReservations.dotyposReservationId}) <> ''`
                )
              )
              .returning()
              .pipe(
                Effect.mapError((cause) =>
                  isActiveSessionTaken(cause)
                    ? new WorkspaceReservationSessionTakenError({
                        reservationId: input.id,
                        message:
                          "Another reservation of the checkout session is active.",
                      })
                    : cause
                )
              );
            if (!restored) return null;
            yield* appendReservationAuditEvent(input.audit, {
              reservationId: restored.id,
              beforeState: "cancelled",
              afterState: "confirmed",
              reason: "operator_restoration",
            });
            if (restored.reservationContactAttends !== null) {
              yield* recordReservationInviteeNotices({
                reservationId: input.id,
                kind: "restoration",
                occurredAt: input.restoredAt,
              });
            }

            // A completed refund and a losing attempt's own refund stay in place.
            yield* db
              .update(paymentAttempts)
              .set({ refundState: "not_required", updatedAt: input.restoredAt })
              .where(
                and(
                  eq(paymentAttempts.workspaceReservationId, input.id),
                  eq(paymentAttempts.refundState, "required"),
                  or(
                    sql`${paymentAttempts.id} = ${restored.activePaymentAttemptId}`,
                    notExists(
                      db
                        .select({ id: reservationPaymentWindows.orderId })
                        .from(reservationPaymentWindows)
                        .where(
                          eq(
                            reservationPaymentWindows.orderId,
                            paymentAttempts.orderId
                          )
                        )
                    )
                  )
                )
              );
            if (restored.activePaymentAttemptId) {
              yield* updateWinningFioRefundDisposition({
                paymentAttemptId: restored.activePaymentAttemptId,
                disposition: "winner",
              });
            }
            const attempts = yield* db
              .select({
                amountExponent: paymentAttempts.amountExponent,
                amountValue: paymentAttempts.amountValue,
                currency: paymentAttempts.currency,
                refundState: paymentAttempts.refundState,
                refundedAmountValue: paymentAttempts.refundedAmountValue,
                state: paymentAttempts.state,
              })
              .from(paymentAttempts)
              .where(eq(paymentAttempts.workspaceReservationId, input.id))
              .orderBy(asc(paymentAttempts.createdAt), asc(paymentAttempts.id));
            return {
              reservation: yield* decodeWorkspaceReservation(restored),
              paymentAttempts: attempts,
            };
          },
          (effect, input) =>
            effect.pipe(Effect.annotateLogs({ reservationId: input.id }))
        ),
        recordCancellationEmailSent: Effect.fn(
          "workspaceReservations.recordCancellationEmailSent"
        )(
          function* (input) {
            // Bookkeeping: the row's revision stays as it is.
            const updated = yield* db
              .update(workspaceReservations)
              .set({ cancellationEmailSentAt: input.sentAt })
              .where(
                and(
                  eq(workspaceReservations.id, input.id),
                  eq(workspaceReservations.reservationState, "cancelled"),
                  eq(
                    workspaceReservations.reservationCancelledAt,
                    input.cancelledAt
                  )
                )
              )
              .returning({ id: workspaceReservations.id });
            return updated.length > 0;
          },
          (effect, input) =>
            effect.pipe(Effect.annotateLogs({ reservationId: input.id }))
        ),
        settleOwedRestorationEmail: Effect.fn(
          "workspaceReservations.settleOwedRestorationEmail"
        )(
          function* (input) {
            // Bookkeeping: the row's revision stays as it is.
            const settled = yield* db
              .update(workspaceReservations)
              .set({ cancellationEmailSentAt: null })
              .where(
                and(
                  eq(workspaceReservations.id, input.id),
                  eq(workspaceReservations.reservationState, "confirmed"),
                  eq(
                    workspaceReservations.cancellationEmailSentAt,
                    input.cancellationEmailSentAt
                  )
                )
              )
              .returning({ id: workspaceReservations.id });
            return settled.length > 0;
          },
          (effect, input) =>
            effect.pipe(Effect.annotateLogs({ reservationId: input.id }))
        ),
        // Only a booked reservation's cancellation records the event
        // (completeRequestedCancellation, and the capture reconciler, both
        // require reservation_confirmed_at). Once confirmed, a row never
        // returns to `held`, so its active payment attempt, the paid one,
        // never changes, and a paid attempt never becomes failed, cancelled
        // or expired. Late-payment recovery starts only for such a terminal
        // attempt and settles a non-active one only as a refund, so it never
        // confirms a row with this event; only a restore does.
        findLastCancelledAt: Effect.fn(
          "workspaceReservations.findLastCancelledAt"
        )(
          function* (id) {
            const [event] = yield* db
              .select({ occurredAt: customerEvents.occurredAt })
              .from(customerEvents)
              .where(
                and(
                  eq(customerEvents.kind, "reservation-cancelled"),
                  eq(customerEvents.workspaceReservationId, id)
                )
              )
              .orderBy(desc(customerEvents.occurredAt))
              .limit(1)
              .pipe(retryDatabaseRead);
            return event?.occurredAt ?? null;
          },
          (effect, reservationId) =>
            effect.pipe(Effect.annotateLogs({ reservationId }))
        ),
        markRequestedCancellationFailed,
        recordHoldCleanupSkipped: Effect.fn(
          "workspaceReservations.recordHoldCleanupSkipped"
        )(function* (input) {
          const updated = yield* db
            .update(workspaceReservations)
            .set({
              reservationHoldExpiredAt: input.holdExpiredAt,
              ...holdOutcomeColumns("payment_unconfirmed"),
              updatedAt: Temporal.Now.instant(),
            })
            .where(
              and(
                eq(workspaceReservations.id, input.id),
                eq(workspaceReservations.reservationState, "held"),
                sql`${workspaceReservations.paymentState} <> 'paid'`,
                lte(
                  workspaceReservations.reservationHoldExpiresAt,
                  input.holdExpiredAt
                )
              )
            )
            .returning({ id: workspaceReservations.id });
          yield* ensureUpdated(
            updated,
            "workspaceReservations.recordHoldCleanupSkipped",
            input.id,
            "Only unpaid expired held reservations can record skipped cleanup."
          );
        }),
        markReservationConfirmed: Effect.fn(
          "workspaceReservations.markReservationConfirmed"
        )(function* (input) {
          const confirmation = transaction(
            Effect.gen(function* () {
              const updated = yield* db
                .update(workspaceReservations)
                .set({
                  reservationState: "confirmed",
                  reservationConfirmedAt: input.confirmedAt,
                  updatedAt: Temporal.Now.instant(),
                })
                .where(
                  and(
                    eq(workspaceReservations.id, input.id),
                    eq(workspaceReservations.reservationState, "held"),
                    eq(workspaceReservations.paymentState, "paid"),
                    eq(workspaceReservations.fulfillmentState, "processing")
                  )
                )
                .returning({
                  id: workspaceReservations.id,
                  reservationContactAttends:
                    workspaceReservations.reservationContactAttends,
                  dotyposCustomerId: workspaceReservations.dotyposCustomerId,
                });
              yield* ensureUpdated(
                updated,
                "workspaceReservations.markReservationConfirmed",
                input.id,
                "Only processing paid held reservations can be marked confirmed."
              );
              const [confirmed] = updated;
              if (confirmed) {
                if (confirmed.reservationContactAttends !== null) {
                  yield* recordReservationInviteeNotices({
                    reservationId: input.id,
                    kind: "invitation",
                    occurredAt: input.confirmedAt,
                  });
                }
                yield* recordCustomerEvent({
                  kind: "reservation-booked",
                  occurredAt: input.confirmedAt,
                  dotyposCustomerId: confirmed.dotyposCustomerId,
                  workspaceReservationId: input.id,
                });
              }
            })
          );
          yield* confirmation;
        }),
        selectExpiredHolds: Effect.fn(
          "workspaceReservations.selectExpiredHolds"
        )(
          function* (input) {
            const reservations = yield* db
              .select()
              .from(workspaceReservations)
              .where(
                and(
                  isNull(workspaceReservations.passId),
                  or(
                    eq(workspaceReservations.reservationState, "held"),
                    and(
                      inArray(workspaceReservations.reservationState, [
                        "cancellation_failed",
                        "cancelling",
                      ]),
                      eq(workspaceReservations.holdOutcome, "cancellation_owed")
                    )
                  ),
                  sql`${workspaceReservations.paymentState} <> 'paid'`,
                  lte(workspaceReservations.reservationHoldExpiresAt, input.now)
                )
              )
              .orderBy(
                sql`coalesce(${workspaceReservations.reservationHoldExpiredAt}, ${workspaceReservations.reservationHoldExpiresAt})`,
                asc(workspaceReservations.reservationHoldExpiresAt),
                asc(workspaceReservations.id)
              )
              .limit(input.limit)
              .pipe(retryDatabaseRead);
            return yield* Effect.forEach(
              reservations,
              decodeWorkspaceReservation
            );
          },
          (effect, input) => effect.pipe(Effect.annotateLogs(input))
        ),
        selectOverdueHoldCreations: Effect.fn(
          "workspaceReservations.selectOverdueHoldCreations"
        )(function* (input) {
          const reservations = yield* db
            .select()
            .from(workspaceReservations)
            .where(
              and(
                isNull(workspaceReservations.passId),
                eq(workspaceReservations.reservationState, "creating_hold"),
                ne(storedReservationKind, "table"),
                lte(workspaceReservations.reservationHoldExpiresAt, input.now)
              )
            )
            .orderBy(
              asc(workspaceReservations.reservationHoldExpiresAt),
              asc(workspaceReservations.id)
            )
            .limit(input.limit)
            .pipe(retryDatabaseRead);
          return yield* Effect.forEach(
            reservations,
            decodeWorkspaceReservation
          );
        }),
        selectFailedHoldReleases: Effect.fn(
          "workspaceReservations.selectFailedHoldReleases"
        )(function* (input) {
          const reservations = yield* db
            .select()
            .from(workspaceReservations)
            .where(
              and(
                isNull(workspaceReservations.passId),
                inArray(workspaceReservations.reservationState, [
                  "cancellation_failed",
                  "cancelling",
                ]),
                // Every other outcome has its own rule or waits for staff.
                isNull(workspaceReservations.holdOutcome),
                // No cause: the failed attach of a new hold, or a cancellation
                // from before causes were recorded.
                or(
                  isNull(workspaceReservations.cancellationCause),
                  notInArray(workspaceReservations.cancellationCause, [
                    "operator",
                    "customer_withdrawal",
                  ])
                ),
                isNull(workspaceReservations.reservationConfirmedAt),
                inArray(workspaceReservations.paymentState, [
                  "not_started",
                  ...endedUnpaidPaymentStates,
                ]),
                hasNoOpenOrReceivedPayment(db),
                lte(
                  workspaceReservations.reservationHoldExpiresAt,
                  input.now.subtract(failedHoldReleaseRetryAfter)
                )
              )
            )
            .orderBy(
              asc(workspaceReservations.updatedAt),
              asc(workspaceReservations.id)
            )
            .limit(input.limit)
            .pipe(retryDatabaseRead);
          const readable = yield* Effect.forEach(reservations, (row) =>
            decodeWorkspaceReservation(row).pipe(
              Effect.tapError((cause) =>
                Effect.logError("Failed hold release passed over: unreadable", {
                  orderId: row.id,
                  cause,
                })
              ),
              Effect.option
            )
          );
          return readable.flatMap(Option.toArray);
        }),
        ...makeAvailabilityClaims(db),
        hasAttachedOpenSpaceMove: Effect.fn(
          "workspaceReservations.hasAttachedOpenSpaceMove"
        )(function* (id) {
          const [pending] = yield* db
            .select({ id: openSpaceTableMoves.generation })
            .from(openSpaceTableMoves)
            .where(
              and(
                eq(openSpaceTableMoves.reservationId, id),
                isNotNull(openSpaceTableMoves.attachedAt),
                isNull(openSpaceTableMoves.settledAt)
              )
            );
          return pending !== undefined;
        }),
        listForCustomer: Effect.fn("workspaceReservations.listForCustomer")(
          function* (input) {
            const rows = yield* db
              .select({
                id: workspaceReservations.id,
                dotyposReservationId:
                  workspaceReservations.dotyposReservationId,
                reservationPurpose: workspaceReservations.reservationPurpose,
                reservationState: workspaceReservations.reservationState,
                paymentState: workspaceReservations.paymentState,
                fulfillmentState: workspaceReservations.fulfillmentState,
                locale: workspaceReservations.locale,
                reservationDetails: workspaceReservations.reservationDetails,
                reservationCreatedAt:
                  workspaceReservations.reservationCreatedAt,
                reservationConfirmedAt:
                  workspaceReservations.reservationConfirmedAt,
                reservationCancelledAt:
                  workspaceReservations.reservationCancelledAt,
                paidAt: workspaceReservations.paidAt,
                fulfilledAt: workspaceReservations.fulfilledAt,
              })
              .from(workspaceReservations)
              .where(
                eq(
                  workspaceReservations.dotyposCustomerId,
                  input.dotyposCustomerId
                )
              )
              .orderBy(
                asc(workspaceReservations.createdAt),
                asc(workspaceReservations.id)
              )
              .limit(readLimitSentinel(input.limit))
              .pipe(retryDatabaseRead);
            const bounded = yield* requireWithinReadLimit(rows, input.limit);
            const decoded = yield* decodeRows(bounded);
            return decoded.map(
              ({
                reservationDetails,
                ...record
              }): CustomerReservationRecord => ({
                ...record,
                product: reservationDetails,
              })
            );
          },
          (effect, { dotyposCustomerId, limit }) =>
            effect.pipe(Effect.annotateLogs({ dotyposCustomerId, limit }))
        ),
      } satisfies IWorkspaceReservationRepository;
    })
  );

  static Live = this.Default.pipe(Layer.provide(WorkspaceDatabase.Default));
}
