import {
  type DotyposReservation,
  type DotyposReservationId,
  DotyposService,
} from "@deskohub/dotypos";
import type { PaymentAttemptId } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  hasReservationIntervalEnded,
  type ReservationInterval,
} from "@deskohub/workspace-domain/features/reservation/reservation-interval";
import { currentInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Context, Data, Effect, Layer, Option, Predicate } from "effect";
import { WorkspaceDatabaseAdvisoryLock } from "../../../../db/postgres-advisory-lock";
import type { LatePaymentRecovery } from "../../../../db/schema";
import { WorkspaceLockSections } from "../../../../db/workspace-locks";
import { AccountingDocumentSnapshots } from "../../../accounting/accounting-document-snapshots";
import { WorkspaceAvailabilityService } from "../../../reservation/backend/workspace-availability.service";
import {
  type WorkspaceReservation,
  WorkspaceReservationRepository,
} from "../../../reservation/backend/workspace-reservation.repository";
import { OpenSpaceTableMoves } from "../../../team-table/backend/open-space-table-moves";
import {
  readDisplacedTeamTableHold,
  type TeamTableBookingCapacity,
  type TeamTablePaymentCapacity,
  withTeamTablePaymentCapacity,
} from "../../../team-table/backend/team-table-booking-capacity";
import {
  type TeamTableHoldClaim,
  TeamTableHoldClaims,
} from "../../../team-table/backend/team-table-hold-claims";
import { ReservationFulfillment } from "../fulfillment/reservation-fulfillment.service";
import {
  HoldCancellationInProgress,
  UnpaidHoldRelease,
} from "../holds/unpaid-hold-release.service";
import {
  type ClaimedLatePaymentRecovery,
  isReusableHold,
  LatePaymentRecoveryRepository,
  latePaymentAfterAdministrationCancellationFailureCode,
  latePaymentAfterUnfinishedBankStepFailureCode,
  latePaymentMoneyReturnedFailureCode,
  type ReturnedLatePaymentMoney,
} from "../repositories/late-payment-recovery.repository";
import { isOperatorCancelled } from "../repositories/payment-lifecycle.repository";
import { paymentUnfinishedAtBankStepFailureCode } from "../repositories/payment-lifecycle-state";
import {
  formatWorkspaceReservationNote,
  withWorkspaceReservationCapacity,
} from "../reservation/dotypos-reservation.adapter";
import {
  findOrderCoworkStay,
  findOrderDotyposReservations,
  type RecreatedReservation,
  rebuildAcceptedReservation,
  resumeOrCreateOrderDotyposReservation,
} from "../reservation/order-dotypos-reservation";
import {
  getWorkspaceReservationInterval,
  WorkspaceTableAssignmentService,
} from "../reservation/workspace-table-assignment.service";
import {
  type LatePaymentMoney,
  LatePaymentMoneyService,
} from "./late-payment-money.service";

export const latePaymentRecoveryMaxExecutionSeconds = 5 * 60;
/** How long a run may hold a recovery before another run takes it over. */
export const recoveryClaimTimeout = () =>
  Temporal.Duration.from({
    seconds: latePaymentRecoveryMaxExecutionSeconds + 60,
  });

type TeamReplacement = {
  readonly claim: TeamTableHoldClaim;
  readonly record: DotyposReservation;
};

type LatePaymentRecoveryOutcome =
  | "ignored"
  | "recovered"
  | "refund_required"
  | "review_required";

class LatePaymentRecoveryError extends Data.TaggedError(
  "LatePaymentRecoveryError"
)<{
  readonly paymentAttemptId: PaymentAttemptId;
  readonly message: string;
  readonly cause?: unknown;
}> {}

export interface ILatePaymentRecoveryService {
  /**
   * Recovers the reservation a verified late payment was for, or settles the
   * payment for a refund or review. Runs under the order's lock section,
   * which hold cleanup also holds, so the attempt's checks and the hold work
   * see no concurrent release of the order's hold. The provider is asked again
   * before the hold work and before a booking is settled: money that went back
   * since the payment was verified never books anything.
   */
  readonly recover: (input: {
    readonly paymentAttemptId: PaymentAttemptId;
  }) => Effect.Effect<LatePaymentRecoveryOutcome, LatePaymentRecoveryError>;
}

/** Why an original hold Dotypos neither holds NEW nor cancelled needs review. */
const unreleasableOriginalHoldFailureCode = (
  status: DotyposReservation["status"]
) =>
  status === "CONFIRMED"
    ? "late_payment_original_confirmed"
    : "late_payment_original_cancellation_uncertain";

/** Why a reservation without a usable snapshot is refunded. */
const unrecreatableReservationFailureCode = (input: {
  readonly newerReservation: boolean;
}) =>
  input.newerReservation
    ? "late_payment_newer_reservation"
    : "late_payment_snapshot_unavailable";

/**
 * Why a claimed late payment can only be refunded before any hold work: its
 * attempt was superseded, or an operator cancelled the reservation, with or
 * without force.
 */
const unrecoverablePaymentFailureCode = (input: {
  readonly claimed: LatePaymentRecovery;
  readonly reservation: WorkspaceReservation;
}) => {
  if (
    input.reservation.activePaymentAttemptId !== input.claimed.paymentAttemptId
  ) {
    return "late_payment_superseded_attempt";
  }
  if (isOperatorCancelled(input.reservation)) {
    return latePaymentAfterAdministrationCancellationFailureCode;
  }
  return null;
};

const returnedMoneyByCheck = {
  kept: undefined,
  unconfirmed: undefined,
  partly_returned: "partly",
  returned: "fully",
} as const satisfies Record<
  LatePaymentMoney,
  ReturnedLatePaymentMoney | undefined
>;

/** Why a recovery whose payment the provider no longer confirms needs review. */
const latePaymentUnconfirmedFailureCode = "late_payment_no_longer_confirmed";

export class LatePaymentRecoveryService extends Context.Service<
  LatePaymentRecoveryService,
  ILatePaymentRecoveryService
>()("LatePaymentRecoveryService") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const recoveries = yield* LatePaymentRecoveryRepository;
      const reservations = yield* WorkspaceReservationRepository;
      const snapshots = yield* AccountingDocumentSnapshots;
      const availability = yield* WorkspaceAvailabilityService;
      const dotypos = yield* DotyposService;
      const holdRelease = yield* UnpaidHoldRelease;
      const tableAssignments = yield* WorkspaceTableAssignmentService;
      const fulfillment = yield* ReservationFulfillment;
      const advisoryLock = yield* WorkspaceDatabaseAdvisoryLock;
      const latePaymentMoney = yield* LatePaymentMoneyService;
      const moves = Option.getOrUndefined(
        yield* Effect.serviceOption(OpenSpaceTableMoves)
      );
      const claims = Option.getOrUndefined(
        yield* Effect.serviceOption(TeamTableHoldClaims)
      );
      const compensateTeamReplacement = Effect.fnUntraced(function* (input: {
        readonly paymentAttemptId: PaymentAttemptId;
        readonly reservation: WorkspaceReservation;
        readonly team: TeamReplacement;
      }) {
        if (
          !claims ||
          !(yield* claims.compensateReplacement(
            input.team.claim,
            input.reservation.dotyposCustomerId,
            input.team.record,
            yield* currentInstant
          ))
        )
          return yield* retryLater(
            input.paymentAttemptId,
            "A Team Table replacement cancellation is unresolved."
          );
      });

      const settleRefund = (input: {
        readonly paymentAttemptId: PaymentAttemptId;
        readonly workspaceReservationId: WorkspaceReservationId;
        readonly failureCode: string;
        readonly moneyReturned?: ReturnedLatePaymentMoney;
      }) =>
        recoveries.requireRefund({
          ...input,
          completedAt: Temporal.Now.instant(),
        });

      const settleReview = (input: {
        readonly paymentAttemptId: PaymentAttemptId;
        readonly workspaceReservationId: WorkspaceReservationId;
        readonly failureCode: string;
      }) =>
        recoveries.requireReview({
          ...input,
          completedAt: Temporal.Now.instant(),
        });

      const retryLater = (
        paymentAttemptId: PaymentAttemptId,
        message: string
      ) => new LatePaymentRecoveryError({ paymentAttemptId, message });

      const refundRecovery = (
        input: {
          readonly paymentAttemptId: PaymentAttemptId;
          readonly reservation: WorkspaceReservation;
        },
        failureCode: string,
        moneyReturned?: ReturnedLatePaymentMoney
      ) =>
        settleRefund({
          paymentAttemptId: input.paymentAttemptId,
          workspaceReservationId: input.reservation.id,
          failureCode,
          ...(moneyReturned && { moneyReturned }),
        }).pipe(Effect.as("refund_required" as const));

      const reviewRecovery = (
        input: {
          readonly paymentAttemptId: PaymentAttemptId;
          readonly reservation: WorkspaceReservation;
        },
        failureCode: string
      ) =>
        settleReview({
          paymentAttemptId: input.paymentAttemptId,
          workspaceReservationId: input.reservation.id,
          failureCode,
        }).pipe(Effect.as("review_required" as const));

      /**
       * Settles a payment that is no longer paid in full, once nothing is held
       * for it any more.
       */
      const settleUnkeptMoney = (
        input: Parameters<typeof refundRecovery>[0],
        money: Exclude<LatePaymentMoney, "kept">
      ) => {
        const returned = returnedMoneyByCheck[money];
        return returned
          ? refundRecovery(input, latePaymentMoneyReturnedFailureCode, returned)
          : reviewRecovery(input, latePaymentUnconfirmedFailureCode);
      };

      /**
       * The last look before a booking is settled, seconds after the first. An
       * unanswered one keeps the first answer; the daily refund check still
       * finds money that goes back later.
       */
      const recheckMoney = (paymentAttemptId: PaymentAttemptId) =>
        latePaymentMoney
          .check(paymentAttemptId)
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning(
                "Late payment could not be verified again before settlement",
                { paymentAttemptId, cause }
              ).pipe(Effect.as("kept" as const))
            )
          );

      /**
       * Cancels the original Dotypos hold and records the local cancellation so
       * the reservation can only continue through normal reservation creation.
       * Fails (to be retried by the queue) while another workflow owns a fresh
       * cancellation or when Dotypos cannot cancel the hold.
       */
      const releaseOriginalHold = Effect.fn(
        "latePaymentRecovery.releaseOriginalHold"
      )(function* (input: {
        readonly paymentAttemptId: PaymentAttemptId;
        readonly reservation: WorkspaceReservation;
        readonly originalDotyposReservationId: DotyposReservationId;
      }) {
        const outcome = yield* holdRelease.release({
          reason: "late_payment",
          reservationId: input.reservation.id,
          originalDotyposReservationId: input.originalDotyposReservationId,
        });
        if (outcome instanceof HoldCancellationInProgress) {
          return yield* retryLater(
            input.paymentAttemptId,
            "Late-payment recovery is waiting for hold cancellation."
          );
        }
        if (outcome === "unclaimed") {
          return yield* retryLater(
            input.paymentAttemptId,
            "Late-payment recovery could not claim the original hold cancellation."
          );
        }
        if (
          outcome === "already_released" ||
          Predicate.hasProperty(outcome, "released")
        ) {
          return "released" as const;
        }
        if (Predicate.hasProperty(outcome, "refused")) {
          return yield* reviewRecovery(
            input,
            unreleasableOriginalHoldFailureCode(outcome.refused)
          );
        }
        return yield* reviewRecovery(
          input,
          "late_payment_reservation_state_unexpected"
        );
      });

      const findRecreatedReservation = Effect.fnUntraced(function* (input: {
        readonly paymentAttemptId: PaymentAttemptId;
        readonly reservation: WorkspaceReservation;
        readonly originalDotyposReservationId: DotyposReservationId;
      }) {
        const snapshot = yield* snapshots.find(input.paymentAttemptId);
        return snapshot
          ? rebuildAcceptedReservation(
              input.reservation,
              snapshot,
              yield* findOrderCoworkStay({
                order: input.reservation,
                dotyposReservationId: input.originalDotyposReservationId,
              }).pipe(Effect.provideService(DotyposService, dotypos))
            )
          : null;
      });

      // Replacements an earlier run of this recovery created in Dotypos name
      // the payment order in their note.
      const findRecoveryReplacements = (input: {
        readonly reservation: WorkspaceReservation;
        readonly interval: Pick<ReservationInterval, "startsAt" | "endsAt">;
      }) =>
        findOrderDotyposReservations({
          orderId: input.reservation.id,
          interval: input.interval,
        }).pipe(Effect.provideService(DotyposService, dotypos));

      // A replacement from an interrupted earlier run already passed the
      // availability check and table assignment before it was created; null
      // when a new one can no longer be provided.
      const resumeOrCreateReplacement = Effect.fnUntraced(function* (
        input: {
          readonly paymentAttemptId: PaymentAttemptId;
          readonly reservation: WorkspaceReservation;
          readonly recreated: RecreatedReservation;
          readonly replacements: readonly DotyposReservation[];
        },
        capacity?: TeamTableBookingCapacity
      ) {
        const selected = input.recreated.reservation;
        if (selected.kind === "table") {
          if (!claims || !capacity)
            return yield* retryLater(
              input.paymentAttemptId,
              "Team Table capacity is unavailable for recovery."
            );
          const created = yield* claims.create({
            reservationId: input.reservation.id,
            customerId: input.reservation.dotyposCustomerId,
            reservation: selected,
            owner: {
              purpose: "late_payment",
              paymentAttemptId: input.paymentAttemptId,
            },
            releasedReservationId:
              input.reservation.dotyposReservationId ?? undefined,
            assign: capacity.assignTableId,
            note: formatWorkspaceReservationNote({
              paymentOrderId: input.reservation.id,
              checkoutDetails: input.recreated.checkoutDetails,
              reservation: selected,
            }),
          });
          if (created.kind === "pending")
            return yield* retryLater(
              input.paymentAttemptId,
              "The Team Table replacement receipt is unresolved."
            );
          if (created.kind === "released") {
            yield* claims.retire(created.claim, yield* currentInstant);
            return null;
          }
          return {
            replacementId: created.record.id,
            replacementState: "confirmed" as const,
            team: { claim: created.claim, record: created.record },
          };
        }
        const settled = yield* resumeOrCreateOrderDotyposReservation({
          order: input.reservation,
          recreated: input.recreated,
          found: input.replacements,
          status: "CONFIRMED",
        }).pipe(
          Effect.provideService(DotyposService, dotypos),
          Effect.provideService(WorkspaceAvailabilityService, availability),
          Effect.provideService(
            WorkspaceTableAssignmentService,
            tableAssignments
          )
        );
        return settled === null
          ? null
          : {
              replacementId: settled.id,
              replacementState:
                settled.status === "CONFIRMED"
                  ? ("confirmed" as const)
                  : ("held" as const),
            };
      });

      // Settles the recovery with the replacement, cancelling it again when a
      // newer reservation, a gone discount or an operator cancellation wins at
      // settlement, then fulfills a recovered reservation.
      const settleWithReplacement = Effect.fnUntraced(function* (input: {
        readonly paymentAttemptId: PaymentAttemptId;
        readonly reservation: WorkspaceReservation;
        readonly replacementId: DotyposReservationId | undefined;
        readonly replacementState: "confirmed" | "held";
        readonly team?: TeamReplacement;
      }) {
        const { reservation } = input;
        if (!input.replacementId) {
          return yield* reviewRecovery(
            input,
            "late_payment_replacement_id_missing"
          );
        }

        const confirmedReplacementId = input.replacementId;
        const cancelReplacement = Effect.suspend(() =>
          input.team
            ? compensateTeamReplacement({ ...input, team: input.team })
            : dotypos.cancelReservation(confirmedReplacementId)
        );
        const compensateReplacement = (failureCode: string) =>
          cancelReplacement.pipe(
            Effect.andThen(refundRecovery(input, failureCode))
          );
        const money = yield* recheckMoney(input.paymentAttemptId);
        if (money !== "kept") {
          yield* cancelReplacement;
          return yield* settleUnkeptMoney(input, money);
        }
        yield* recoveries
          .completeWithReplacement({
            paymentAttemptId: input.paymentAttemptId,
            workspaceReservationId: reservation.id,
            recoveredDotyposReservationId: confirmedReplacementId,
            reservationState: input.replacementState,
            completedAt: Temporal.Now.instant(),
          })
          .pipe(
            Effect.catchTag(
              "LatePaymentRecoveryStateError",
              Effect.fn(function* (cause) {
                const superseded = yield* recoveries.hasNewerActiveReservation(
                  reservation.id
                );
                if (!superseded) return yield* cause;
                yield* compensateReplacement("late_payment_newer_reservation");
              })
            ),
            Effect.catchTags({
              LatePaymentRecoverySessionTakenError: () =>
                compensateReplacement("late_payment_checkout_session_taken"),
              DiscountClaimError: () =>
                compensateReplacement("late_payment_discount_unavailable"),
              EntryPackUnavailableError: () =>
                compensateReplacement("late_payment_entry_pack_unavailable"),
              LatePaymentRecoveryCancelledError: () =>
                compensateReplacement(
                  latePaymentAfterAdministrationCancellationFailureCode
                ),
            }),
            Effect.catch(
              Effect.fnUntraced(function* (cause) {
                if (input.team && claims) {
                  const latest = yield* recoveries.findByPaymentAttemptId(
                    input.paymentAttemptId
                  );
                  if (latest?.state === "recovered") return;
                  const claim = yield* claims.find(reservation.id);
                  if (
                    claim?.generation === input.team.claim.generation &&
                    !claim?.cancelRequestedAt
                  ) {
                    yield* compensateTeamReplacement({
                      ...input,
                      team: input.team,
                    });
                  }
                }
                return yield* Effect.fail(cause);
              })
            )
          );
        const settled = yield* recoveries.findByPaymentAttemptId(
          input.paymentAttemptId
        );
        if (settled?.state === "refund_required") {
          return "refund_required" as const;
        }
        if (input.team && claims && settled?.state === "recovered")
          yield* claims.attached(
            input.team.claim,
            confirmedReplacementId,
            yield* currentInstant
          );
        yield* fulfillment.run(reservation.id);
        return "recovered" as const;
      });

      /**
       * Runs the normal reservation creation for the immutable accepted
       * reservation: ended check, current availability, table assignment, and
       * a new confirmed Dotypos reservation. Refunds only when the reservation
       * can no longer be provided.
       */
      const recreateReservation = Effect.fn(
        "latePaymentRecovery.recreateReservation"
      )(function* (input: {
        readonly paymentAttemptId: PaymentAttemptId;
        readonly reservation: WorkspaceReservation;
        readonly originalDotyposReservationId: DotyposReservationId;
        readonly newerReservation: boolean;
        readonly money: LatePaymentMoney;
        readonly teamCapacity?: TeamTablePaymentCapacity;
      }) {
        const { money } = input;
        const giveUp = (failureCode: string) =>
          money === "kept"
            ? refundRecovery(input, failureCode)
            : settleUnkeptMoney(input, money);
        const recreated = yield* findRecreatedReservation(input);
        if (!recreated) {
          return yield* giveUp(unrecreatableReservationFailureCode(input));
        }

        const interval = yield* getWorkspaceReservationInterval(
          recreated.reservation
        );
        if (hasReservationIntervalEnded(interval, yield* currentInstant)) {
          return yield* giveUp("late_payment_reservation_ended");
        }

        const replacements =
          recreated.reservation.kind === "table"
            ? []
            : yield* findRecoveryReplacements({
                reservation: input.reservation,
                interval,
              });
        if (replacements.length > 1) {
          return yield* reviewRecovery(
            input,
            "late_payment_replacement_ambiguous"
          );
        }

        // An interrupted earlier run may have booked it already.
        if (input.newerReservation || money !== "kept") {
          if (recreated.reservation.kind === "table" && claims) {
            const claim = yield* claims.find(input.reservation.id);
            if (
              claim?.purpose === "late_payment" &&
              claim.paymentAttemptId === input.paymentAttemptId
            ) {
              const receipt = yield* claims.inspect(
                claim,
                input.reservation.dotyposCustomerId
              );
              if (receipt.kind === "unresolved")
                return yield* retryLater(
                  input.paymentAttemptId,
                  "The superseded Team Table replacement is unresolved."
                );
              if (receipt.kind === "active")
                yield* compensateTeamReplacement({
                  ...input,
                  team: { claim, record: receipt.record },
                });
              else yield* claims.retire(claim, yield* currentInstant);
            }
          }
          const orphanedReplacementId = replacements[0]?.id;
          if (orphanedReplacementId) {
            yield* dotypos.cancelReservation(orphanedReplacementId);
          }
          return yield* giveUp("late_payment_newer_reservation");
        }

        const book = Effect.fnUntraced(function* (
          capacity?: TeamTableBookingCapacity
        ) {
          if (
            replacements.length === 0 &&
            hasReservationIntervalEnded(interval, yield* currentInstant)
          )
            return "ended" as const;
          return yield* resumeOrCreateReplacement(
            {
              paymentAttemptId: input.paymentAttemptId,
              reservation: input.reservation,
              recreated,
              replacements,
            },
            capacity
          );
        });
        const replacement = yield* (
          input.teamCapacity
            ? input.teamCapacity
                .withCapacity(book)
                .pipe(
                  Effect.provideService(
                    WorkspaceDatabaseAdvisoryLock,
                    advisoryLock
                  )
                )
            : withWorkspaceReservationCapacity(interval, book())
        ).pipe(
          Effect.catchTag("WorkspaceTableUnavailableError", () =>
            Effect.succeed(null)
          )
        );
        if (replacement === "ended") {
          return yield* refundRecovery(input, "late_payment_reservation_ended");
        }
        if (!replacement) {
          return yield* refundRecovery(
            input,
            "late_payment_reservation_unavailable"
          );
        }
        // The confirmed provider hold now occupies capacity. Settlement can
        // take the lower-ranked referral locks after releasing the date keys.
        return yield* settleWithReplacement({ ...input, ...replacement });
      });

      // A recovery that already ended keeps its outcome; a recovered one runs
      // fulfillment again. Undefined while the recovery is still open.
      const replaySettledRecovery = Effect.fnUntraced(function* (
        current: LatePaymentRecovery | null
      ) {
        if (!current) return "ignored" as const;
        if (current.state === "recovered") {
          yield* fulfillment.run(current.workspaceReservationId);
          return "recovered" as const;
        }
        if (
          current.state === "refund_required" ||
          current.state === "review_required"
        ) {
          return current.state;
        }
        return undefined;
      });

      // Reuses a hold that never passed its deadline. Returns the outcome when
      // reuse settles the recovery, and otherwise whether a newer reservation
      // exists for the recreation that follows.
      const reuseOriginalHold = Effect.fnUntraced(function* (input: {
        readonly claimed: LatePaymentRecovery;
        readonly reservation: WorkspaceReservation;
        readonly release: () => Effect.Effect<
          "released" | "review_required",
          unknown
        >;
      }) {
        const { claimed, reservation } = input;
        const status = yield* dotypos.getReservationStatus(
          claimed.originalDotyposReservationId
        );
        if (status !== "NEW" && status !== "CONFIRMED") {
          return { newerReservation: false };
        }
        const money = yield* recheckMoney(claimed.paymentAttemptId);
        if (money !== "kept") {
          if ((yield* input.release()) === "review_required") {
            return "review_required" as const;
          }
          return yield* settleUnkeptMoney(
            { paymentAttemptId: claimed.paymentAttemptId, reservation },
            money
          );
        }
        const reuse = yield* recoveries
          .completeUsingOriginalReservation({
            paymentAttemptId: claimed.paymentAttemptId,
            workspaceReservationId: reservation.id,
            reservationState: status === "CONFIRMED" ? "confirmed" : "held",
            completedAt: Temporal.Now.instant(),
          })
          .pipe(
            Effect.as("reused" as const),
            Effect.catchTags({
              DiscountClaimError: () =>
                Effect.succeed("discount_unavailable" as const),
              EntryPackUnavailableError: () =>
                Effect.succeed("entry_pack_unavailable" as const),
              // The deadline reached the margin between the first check and
              // the locked settlement: recreate in this same run instead of
              // waiting for the claim timeout.
              OriginalHoldNotReusableError: () =>
                Effect.succeed("hold_not_reusable" as const),
            })
          );
        if (reuse === "reused") {
          yield* fulfillment.run(reservation.id);
          return "recovered" as const;
        }
        if (
          reuse === "discount_unavailable" ||
          reuse === "entry_pack_unavailable"
        ) {
          // Release the seat before refund settlement marks payment paid.
          if ((yield* input.release()) === "review_required") {
            return "review_required" as const;
          }
          return yield* refundRecovery(
            { paymentAttemptId: claimed.paymentAttemptId, reservation },
            reuse === "entry_pack_unavailable"
              ? "late_payment_entry_pack_unavailable"
              : "late_payment_discount_unavailable"
          );
        }
        return {
          newerReservation: yield* recoveries.hasNewerActiveReservation(
            reservation.id
          ),
        };
      });

      // Reuses the original hold when it may be, and otherwise releases it and
      // recreates the reservation through normal reservation creation.
      const recoverClaimedReservation = Effect.fnUntraced(function* (input: {
        readonly claimed: ClaimedLatePaymentRecovery;
        readonly reservation: WorkspaceReservation;
        readonly money: LatePaymentMoney;
        readonly teamCapacity?: TeamTablePaymentCapacity;
      }) {
        const { claimed, reservation, money } = input;
        // The release reads the current row: a concurrent cleanup may have
        // moved it since this run loaded it.
        const release = () =>
          releaseOriginalHold({
            paymentAttemptId: claimed.paymentAttemptId,
            reservation,
            originalDotyposReservationId: claimed.originalDotyposReservationId,
          });

        // Cleanup gave the spot up after an unfinished bank step. Its release
        // may have failed, and a refunded order is paid, which cleanup never
        // selects, so the hold goes first.
        if (
          money === "kept" &&
          claimed.attemptFailureCode === paymentUnfinishedAtBankStepFailureCode
        ) {
          if ((yield* release()) === "review_required") {
            return "review_required" as const;
          }
          return yield* refundRecovery(
            { paymentAttemptId: claimed.paymentAttemptId, reservation },
            latePaymentAfterUnfinishedBankStepFailureCode
          );
        }

        let newerReservation = yield* recoveries.hasNewerActiveReservation(
          reservation.id
        );

        // Only a hold that never passed its deadline was never offered to
        // other customers as free inventory, so only it skips the normal
        // availability check and table assignment.
        if (
          money === "kept" &&
          !newerReservation &&
          isReusableHold(reservation, Temporal.Now.instant())
        ) {
          const reuse = yield* reuseOriginalHold({
            claimed,
            reservation,
            release,
          });
          if (Predicate.isString(reuse)) {
            return reuse;
          }
          newerReservation = reuse.newerReservation;
        }

        if ((yield* release()) === "review_required") {
          return "review_required" as const;
        }
        const released = yield* reservations.findById(reservation.id);
        if (!released) {
          return yield* Effect.die(
            "Late-payment recovery reservation disappeared after release."
          );
        }
        return yield* recreateReservation({
          paymentAttemptId: claimed.paymentAttemptId,
          reservation: released,
          originalDotyposReservationId: claimed.originalDotyposReservationId,
          newerReservation,
          money,
          teamCapacity: input.teamCapacity,
        });
      });

      // Claims the recovery and recovers it. The caller holds the order's
      // section, so the attempt's checks below stay true for the hold work.
      const recoverClaimed = Effect.fnUntraced(function* (input: {
        readonly paymentAttemptId: PaymentAttemptId;
        readonly workspaceReservationId: WorkspaceReservationId;
        readonly teamCapacity?: TeamTablePaymentCapacity;
      }) {
        if (
          yield* reservations.hasAttachedOpenSpaceMove(
            input.workspaceReservationId
          )
        ) {
          return yield* retryLater(
            input.paymentAttemptId,
            "A table move is still retiring the original reservation hold."
          );
        }
        // Asked before the claim, so an unanswered lookup holds nothing up.
        const money = yield* latePaymentMoney.check(input.paymentAttemptId);
        const claimed = yield* recoveries.claim({
          paymentAttemptId: input.paymentAttemptId,
          staleProcessingBefore: Temporal.Now.instant().subtract(
            recoveryClaimTimeout()
          ),
        });
        if (!claimed) {
          return yield* retryLater(
            input.paymentAttemptId,
            "Late-payment recovery is already processing."
          );
        }

        const reservation = yield* reservations.findById(
          claimed.workspaceReservationId
        );
        if (!reservation) {
          return yield* Effect.die(
            "Late-payment recovery reservation missing despite its foreign key."
          );
        }

        const unrecoverableFailureCode = unrecoverablePaymentFailureCode({
          claimed,
          reservation,
        });
        if (unrecoverableFailureCode) {
          return yield* refundRecovery(
            { paymentAttemptId: claimed.paymentAttemptId, reservation },
            unrecoverableFailureCode,
            returnedMoneyByCheck[money]
          );
        }

        return yield* recoverClaimedReservation({
          claimed,
          reservation,
          money,
          teamCapacity: input.teamCapacity,
        });
      });

      const recover = Effect.fn("latePaymentRecovery.recover")(
        function* (input: { readonly paymentAttemptId: PaymentAttemptId }) {
          const current = yield* recoveries.findByPaymentAttemptId(
            input.paymentAttemptId
          );
          const settled = yield* replaySettledRecovery(current);
          if (settled) return settled;
          if (!current) return "ignored" as const;

          const orderId = current.workspaceReservationId;
          const order =
            moves && claims ? yield* reservations.findById(orderId) : null;
          if (order?.reservationDetails.kind === "table" && moves && claims) {
            const recreated = yield* findRecreatedReservation({
              paymentAttemptId: input.paymentAttemptId,
              reservation: order,
              originalDotyposReservationId:
                current.originalDotyposReservationId,
            });
            if (recreated?.reservation.kind === "table") {
              return yield* withTeamTablePaymentCapacity(
                {
                  orderId,
                  reservation: recreated.reservation,
                  lookupDisplacedHold: reservations
                    .findById(orderId)
                    .pipe(
                      Effect.flatMap((row) =>
                        row?.reservationState === "held"
                          ? readDisplacedTeamTableHold(row)
                          : Effect.succeed(undefined)
                      )
                    ),
                },
                (teamCapacity) =>
                  recoverClaimed({
                    ...input,
                    workspaceReservationId: orderId,
                    teamCapacity,
                  })
              ).pipe(
                Effect.provide(
                  Layer.mergeAll(
                    Layer.succeed(WorkspaceDatabaseAdvisoryLock, advisoryLock),
                    Layer.succeed(WorkspaceAvailabilityService, availability),
                    Layer.succeed(WorkspaceReservationRepository, reservations),
                    Layer.succeed(DotyposService, dotypos),
                    Layer.succeed(OpenSpaceTableMoves, moves)
                  )
                )
              );
            }
          }
          return yield* recoverClaimed({
            ...input,
            workspaceReservationId: orderId,
          }).pipe(
            WorkspaceLockSections.reservationOrder(orderId),
            Effect.provideService(WorkspaceDatabaseAdvisoryLock, advisoryLock)
          );
        }
      );

      return LatePaymentRecoveryService.of({
        recover: (input) =>
          recover(input).pipe(
            Effect.mapError((cause) =>
              cause instanceof LatePaymentRecoveryError
                ? cause
                : new LatePaymentRecoveryError({
                    paymentAttemptId: input.paymentAttemptId,
                    message: "Late-payment recovery failed.",
                    cause,
                  })
            )
          ),
      });
    })
  );
}
