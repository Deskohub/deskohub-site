import {
  type DotyposConditionalWriteFailure,
  type DotyposReadFailure,
  type DotyposReservation,
  type DotyposReservationCancelledError,
  type DotyposReservationId,
  DotyposService,
} from "@deskohub/dotypos";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Context, Data, Effect, Layer, Match } from "effect";
import {
  WorkspaceDatabase,
  type WorkspaceTransaction,
} from "../../../db/database.service";
import {
  type DatabaseQueryError,
  isDatabaseQueryError,
} from "../../../db/sql-constraint";
import type { CheckedBookingChanged } from "../../administration/checked-booking";
import {
  administrationForcedPaymentCancellationFailureCode,
  isCancelledOnRequest,
} from "../../checkout/backend/repositories/payment-lifecycle.repository";
import type { EntryPackWithdrawalCancellation } from "../../passes/backend/entry-pack-redemption";
import {
  canCancelReservation,
  getCancellationBlockingDelivery,
  REQUESTED_CANCELLATION_RETRY_AFTER_MS,
} from "../reservation-cancellation-policy";
import {
  type ClaimedReservation,
  type RequestedCancellationCause,
  type RequestedCancellationRefund,
  type WorkspaceReservation,
  WorkspaceReservationRepository,
} from "./workspace-reservation.repository";
import {
  type WorkspaceReservationDetails,
  WorkspaceReservationService,
} from "./workspace-reservation.service";

export type ReservationCancellationFailureReason =
  | "not_found"
  | "delivery_in_progress"
  | "confirmation_in_progress"
  | "late_payment_recovery_in_progress"
  | "invalid_state"
  | "cancelled_in_dotypos"
  | "pending_payment"
  | "changed"
  | "reservation_unavailable"
  | "details_unavailable"
  | "claim_failed"
  | "dotypos_failed"
  | "record_failed"
  | "invoice_unavailable"
  | "confirmation_stale";

export class ReservationCancellationError extends Data.TaggedError(
  "ReservationCancellationError"
)<{
  readonly code: "not_found" | "not_cancellable" | "cancellation_failed";
  /** Why the cancellation stopped, so a caller can explain it in its own words. */
  readonly reason: ReservationCancellationFailureReason;
  readonly message: string;
  readonly cause?: unknown;
}> {}

export type ReservationCancellationInput = {
  readonly reservationId: WorkspaceReservationId;
  readonly cause: RequestedCancellationCause;
  /** The withdrawn pass that funded this booking, when cancelling its claim. */
  readonly entryPackWithdrawal?: EntryPackWithdrawalCancellation;
  /** An administrator's override that cancels a pending payment too. */
  readonly force?: boolean;
  /** What the payment owes back; absent, the whole Nexi payment is owed. */
  readonly refund?: RequestedCancellationRefund;
};

/** What a caller adds to the transactions that move the reservation. */
export type ReservationCancellationSteps<Recorded> = {
  /**
   * Judges the booking Dotypos holds as its cancellation there begins, also
   * one already cancelled: only an accepted one is cancelled and recorded.
   * Absent, Dotypos cancels whatever it holds.
   */
  readonly checkBooking?: (
    live: DotyposReservation
  ) => Effect.Effect<void, CheckedBookingChanged | DotyposReadFailure>;
  /** Commits with the claim, before Dotypos is asked. Failing undoes the claim. */
  readonly claimed: (claim: {
    readonly reservation: ClaimedReservation;
    /** The claim ended a pending payment too. */
    readonly forcedPendingPayment: boolean;
  }) => Effect.Effect<
    void,
    ReservationCancellationError | DatabaseQueryError,
    WorkspaceTransaction
  >;
  /** Commits with the completed cancellation, or fails it. */
  readonly completed: (completion: {
    readonly cancelledAt: Temporal.Instant;
  }) => Effect.Effect<Recorded, unknown, WorkspaceTransaction>;
  /** Commits with a cancellation that stopped in Dotypos or at its record. */
  readonly failed: (
    step: CancellationStep
  ) => Effect.Effect<void, unknown, WorkspaceTransaction>;
};

/** The step a claimed cancellation stopped at. */
type CancellationStep = "dotypos" | "record";

/**
 * Runs once a reservation may be cancelled, before anything is claimed:
 * refuses the cancellation, or answers what the caller adds to it.
 */
type BeginCancellation<Recorded> = (booking: {
  readonly reservation: WorkspaceReservation;
  readonly details: WorkspaceReservationDetails;
}) => Effect.Effect<
  ReservationCancellationSteps<Recorded>,
  ReservationCancellationError
>;

type ReservationCancellationResult<Recorded> =
  | { readonly outcome: "already_cancelled" }
  | {
      readonly outcome: "cancelled";
      readonly cancelledAt: Temporal.Instant;
      /** What the caller's own step recorded with the cancellation. */
      readonly recorded: Recorded;
      /** The reservation as it stood before cancellation. */
      readonly reservation: WorkspaceReservationDetails;
    };

interface IReservationCancellation {
  /**
   * Cancels a reservation an administrator or the customer asked to cancel:
   * claims it, which expires its access, cancels the Dotypos booking, then
   * records the cancellation with the refund its payment owes. Repeating a
   * cancellation that failed part way resumes it; a cancelled reservation
   * answers `already_cancelled`.
   */
  readonly cancel: (
    input: ReservationCancellationInput
  ) => Effect.Effect<
    ReservationCancellationResult<void>,
    ReservationCancellationError
  >;
  /** `cancel` with the caller's own steps in its transactions. */
  readonly cancelWith: <Recorded>(
    input: ReservationCancellationInput,
    begin: BeginCancellation<Recorded>
  ) => Effect.Effect<
    ReservationCancellationResult<Recorded>,
    ReservationCancellationError
  >;
}

const noSteps: ReservationCancellationSteps<void> = {
  claimed: () => Effect.void,
  completed: () => Effect.void,
  failed: () => Effect.void,
};

/** The reservation cancellation lifecycle every requested cancellation runs. */
export class ReservationCancellation extends Context.Service<
  ReservationCancellation,
  IReservationCancellation
>()("@deskohub-workspace/reservation/ReservationCancellation") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const { transaction } = yield* WorkspaceDatabase;
      const dotypos = yield* DotyposService;
      const reservations = yield* WorkspaceReservationRepository;
      const reservationDetails = yield* WorkspaceReservationService;

      const claimCancellation = Effect.fnUntraced(function* (
        current: WorkspaceReservation,
        expectedDotyposReservationId: DotyposReservationId,
        cause: RequestedCancellationCause,
        forcedPendingPayment: boolean,
        entryPackWithdrawal: EntryPackWithdrawalCancellation | undefined
      ) {
        const pendingPaymentCancellation = getPendingPaymentCancellation(
          current,
          forcedPendingPayment
        );
        const claimed = yield* reservations
          .claimRequestedCancellation({
            id: current.id,
            expectedDotyposReservationId,
            cause,
            entryPackWithdrawal,
            ...(pendingPaymentCancellation && {
              pendingPaymentCancellation,
            }),
            staleCancellingBefore: Temporal.Now.instant().subtract({
              milliseconds: REQUESTED_CANCELLATION_RETRY_AFTER_MS,
            }),
          })
          .pipe(
            Effect.mapError((error) =>
              Match.value(error).pipe(
                Match.tag(
                  "LatePaymentRecoveryProcessingError",
                  (processing) =>
                    new ReservationCancellationError({
                      code: "not_cancellable",
                      reason: "late_payment_recovery_in_progress",
                      message: processing.message,
                      cause: processing,
                    })
                ),
                Match.orElse(claimFailed)
              )
            )
          );
        if (!claimed) {
          return yield* new ReservationCancellationError({
            code: "not_cancellable",
            reason: "changed",
            message:
              "The reservation changed while cancellation was starting. Refresh and try again.",
          });
        }
        return claimed;
      });

      /** Marks the claim failed, with what the caller records about it. */
      const markFailed = (
        claimed: WorkspaceReservation,
        step: CancellationStep,
        steps: Pick<ReservationCancellationSteps<unknown>, "failed">,
        failureCode: string,
        cancelledInDotypos = false
      ) =>
        transaction(
          reservations
            .markRequestedCancellationFailed({
              id: claimed.id,
              claimedAt: claimed.updatedAt,
              failureCode,
              ...(cancelledInDotypos && { cancelledInDotypos }),
            })
            .pipe(Effect.andThen(() => steps.failed(step)))
        ).pipe(Effect.ignore);

      /**
       * Cancels the reservation in Dotypos, or nothing when `checkBooking`
       * refuses the booking there. After a failure the booking is read again:
       * one already cancelled, and accepted, counts as done, since only the
       * answer was lost. Otherwise the claim is marked failed, with the
       * sighting of a changed booking somebody cancelled in Dotypos.
       */
      const cancelInDotypos = Effect.fnUntraced(function* (
        details: WorkspaceReservationDetails,
        claimed: WorkspaceReservation,
        cause: RequestedCancellationCause,
        administrationForceCancellation: boolean,
        steps: Pick<
          ReservationCancellationSteps<unknown>,
          "checkBooking" | "failed"
        >
      ) {
        const { dotyposReservationId: id } = details;
        const { checkBooking } = steps;
        if (!checkBooking && details.providerStatus === "CANCELLED") return;
        const request: Effect.Effect<
          unknown,
          | CheckedBookingChanged
          | DotyposReservationCancelledError
          | DotyposConditionalWriteFailure
        > = checkBooking
          ? dotypos.setReservationStatusIf({
              reservationId: id,
              status: "CANCELLED",
              check: checkBooking,
            })
          : dotypos.cancelReservation(id);
        yield* request.pipe(
          Effect.catch((error) =>
            error._tag === "CheckedBookingChanged"
              ? Effect.fail(error)
              : dotypos.getReservationWithoutCustomer(id).pipe(
                  Effect.tap((live) => checkBooking?.(live) ?? Effect.void),
                  Effect.filterOrFail(
                    ({ status }) => status === "CANCELLED",
                    () => error
                  ),
                  Effect.mapError((reread) =>
                    reread._tag === "CheckedBookingChanged" ? reread : error
                  )
                )
          ),
          Effect.tapError((error) =>
            markFailed(
              claimed,
              "dotypos",
              steps,
              getCancellationFailureCode(
                administrationForceCancellation,
                cancellationFailureCodes[cause].dotypos
              ),
              error._tag === "CheckedBookingChanged" && error.cancelled
            )
          ),
          Effect.mapError((error) =>
            error._tag === "CheckedBookingChanged" ||
            (checkBooking && error._tag === "DotyposVersionConflict")
              ? confirmationStale()
              : cancellationFailed(
                  "dotypos_failed",
                  "Dotypos could not cancel the reservation.",
                  error
                )
          )
        );
      });

      /**
       * Records the completed cancellation and what the caller adds to it in
       * one transaction, or marks the claim failed when that fails.
       */
      const recordCancellation = <Recorded>(
        claimed: WorkspaceReservation,
        cause: RequestedCancellationCause,
        administrationForceCancellation: boolean,
        refund: RequestedCancellationRefund | undefined,
        steps: ReservationCancellationSteps<Recorded>
      ) =>
        Effect.suspend(() => {
          const cancelledAt = Temporal.Now.instant();
          return transaction(
            reservations
              .completeRequestedCancellation({
                id: claimed.id,
                cancelledAt,
                claimedAt: claimed.updatedAt,
                failureCode: getCancellationFailureCode(
                  administrationForceCancellation,
                  null
                ),
                ...(refund && { refund }),
              })
              .pipe(Effect.andThen(() => steps.completed({ cancelledAt })))
          ).pipe(
            Effect.tapError(() =>
              markFailed(
                claimed,
                "record",
                steps,
                getCancellationFailureCode(
                  administrationForceCancellation,
                  cancellationFailureCodes[cause].local
                )
              )
            ),
            Effect.mapError((error) =>
              cancellationFailed(
                "record_failed",
                "The completed cancellation could not be recorded.",
                error
              )
            ),
            Effect.map((recorded) => ({ cancelledAt, recorded }))
          );
        });

      const cancelWith = <Recorded>(
        input: ReservationCancellationInput,
        begin: BeginCancellation<Recorded>
      ): Effect.Effect<
        ReservationCancellationResult<Recorded>,
        ReservationCancellationError
      > =>
        Effect.gen(function* () {
          const current = yield* reservations
            .findById(input.reservationId)
            .pipe(
              Effect.mapError((error) =>
                cancellationFailed(
                  "reservation_unavailable",
                  "The reservation could not be loaded.",
                  error
                )
              )
            );
          if (!current) {
            return yield* new ReservationCancellationError({
              code: "not_found",
              reason: "not_found",
              message: "The reservation was not found.",
            });
          }
          if (input.cause === "operator" && current.passId) {
            return yield* new ReservationCancellationError({
              code: "not_cancellable",
              reason: "invalid_state",
              message: "Cancel or change validity on the Unlimited pass.",
            });
          }
          if (current.reservationState === "cancelled") {
            if (
              input.cause === "customer_withdrawal" &&
              current.cancellationCause !== input.cause &&
              !input.entryPackWithdrawal
            ) {
              return yield* new ReservationCancellationError({
                code: "not_cancellable",
                reason: "invalid_state",
                message:
                  "The reservation was cancelled outside the withdrawal.",
              });
            }
            return { outcome: "already_cancelled" } as const;
          }
          const forcedPendingPayment =
            current.paymentState === "pending" && input.force === true;
          // A retry finds the payment already cancelled by the forced claim.
          const administrationForceCancellation =
            forcedPendingPayment ||
            (current.paymentState === "cancelled" &&
              isCancelledOnRequest(current));
          if (
            !canCancelReservation(
              current,
              Temporal.Now.instant(),
              forcedPendingPayment,
              input.cause
            )
          ) {
            return yield* getUncancellableReservationError(
              current,
              input.cause
            );
          }

          const details = yield* reservationDetails
            .getReservation(current.id)
            .pipe(
              Effect.mapError((error) =>
                cancellationFailed(
                  "details_unavailable",
                  "The current reservation details could not be loaded.",
                  error
                )
              )
            );
          const refusal = getPendingPaymentRefusal(
            current,
            forcedPendingPayment
          );
          if (refusal) return yield* refusal;
          const steps = yield* begin({ reservation: current, details });

          // The claim's row lock makes invoice issuance wait, and issuance
          // refuses a cancelling reservation, so what the caller's step reads
          // about an invoice still holds when the cancellation completes.
          const claimed = yield* transaction(
            claimCancellation(
              current,
              details.dotyposReservationId,
              input.cause,
              forcedPendingPayment,
              input.entryPackWithdrawal
            ).pipe(
              Effect.tap((reservation) =>
                steps.claimed({ reservation, forcedPendingPayment })
              )
            )
          ).pipe(
            Effect.mapError((error) =>
              isDatabaseQueryError(error) ? claimFailed(error) : error
            )
          );

          yield* cancelInDotypos(
            details,
            claimed,
            input.cause,
            administrationForceCancellation,
            steps
          );

          const { cancelledAt, recorded } = yield* recordCancellation(
            claimed,
            input.cause,
            administrationForceCancellation,
            input.entryPackWithdrawal
              ? { targetValue: "full", releasesPromotions: false }
              : input.refund,
            steps
          );

          return {
            outcome: "cancelled",
            cancelledAt,
            recorded,
            reservation: details,
          } as const;
        }).pipe(
          Effect.withSpan("ReservationCancellation.cancel"),
          Effect.annotateLogs({
            reservationId: input.reservationId,
            cancellationCause: input.cause,
          })
        );

      return {
        cancel: (input) => cancelWith(input, () => Effect.succeed(noSteps)),
        cancelWith,
      } satisfies IReservationCancellation;
    })
  );
}

/** The failure code a requested cancellation records for each failed step. */
const cancellationFailureCodes = {
  operator: {
    dotypos: "admin_dotypos_cancel_failed",
    local: "admin_local_cancel_failed",
  },
  customer_withdrawal: {
    dotypos: "withdrawal_dotypos_cancel_failed",
    local: "withdrawal_local_cancel_failed",
  },
} as const satisfies Record<
  RequestedCancellationCause,
  { readonly dotypos: string; readonly local: string }
>;

const cancellationFailed = (
  reason: ReservationCancellationFailureReason,
  message: string,
  cause: unknown
) =>
  new ReservationCancellationError({
    code: "cancellation_failed",
    reason,
    message,
    cause,
  });

/** The booking is no longer what the operator confirmed cancelling. */
export const confirmationStale = () =>
  new ReservationCancellationError({
    code: "not_cancellable",
    reason: "confirmation_stale",
    message:
      "The reservation or its payment changed since the cancellation was confirmed. Refresh and review its customer, product, time and amounts again.",
  });

const claimFailed = (cause: unknown) =>
  cancellationFailed(
    "claim_failed",
    "The reservation could not be claimed for cancellation.",
    cause
  );

/** Why a reservation that can't be cancelled in its current state is refused. */
const getUncancellableReservationError = (
  current: Pick<
    WorkspaceReservation,
    "fulfillmentState" | "fulfilledAt" | "updatedAt"
  >,
  cause: RequestedCancellationCause
) => {
  const delivery = getCancellationBlockingDelivery(current, cause);
  if (delivery === "awaiting_delivery") {
    return new ReservationCancellationError({
      code: "not_cancellable",
      reason: "delivery_in_progress",
      message:
        "The confirmation email is still being delivered. Try again after delivery completes.",
    });
  }
  if (delivery === "processing") {
    return new ReservationCancellationError({
      code: "not_cancellable",
      reason: "confirmation_in_progress",
      message:
        "The reservation is being confirmed. Try again after confirmation finishes.",
    });
  }
  return new ReservationCancellationError({
    code: "not_cancellable",
    reason: "invalid_state",
    message: "The reservation cannot be cancelled in its current state.",
  });
};

/**
 * Refuses a cancellation a pending payment blocks, unless the operator forced
 * it for an active attempt.
 */
const getPendingPaymentRefusal = (
  current: Pick<
    WorkspaceReservation,
    "activePaymentAttemptId" | "paymentState"
  >,
  forcedPendingPayment: boolean
) => {
  if (
    current.paymentState === "pending" &&
    (!forcedPendingPayment || !current.activePaymentAttemptId)
  ) {
    return new ReservationCancellationError({
      code: "not_cancellable",
      reason: "pending_payment",
      message:
        "The reservation has a pending payment. Retry with force only after reviewing the provider payment.",
    });
  }
  return undefined;
};

/** The pending payment a forced cancellation terminalizes with its claim. */
const getPendingPaymentCancellation = (
  current: Pick<WorkspaceReservation, "activePaymentAttemptId">,
  forcedPendingPayment: boolean
) =>
  forcedPendingPayment && current.activePaymentAttemptId
    ? {
        paymentAttemptId: current.activePaymentAttemptId,
        failureCode: administrationForcedPaymentCancellationFailureCode,
      }
    : undefined;

/** A forced cancellation keeps its own failure code on every outcome. */
const getCancellationFailureCode = <Code extends string | null>(
  administrationForceCancellation: boolean,
  code: Code
) =>
  administrationForceCancellation
    ? administrationForcedPaymentCancellationFailureCode
    : code;
