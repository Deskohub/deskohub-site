import { getWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import { and, asc, eq, gt, ne } from "drizzle-orm";
import { Context, Effect, Layer, Option } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import {
  contractWithdrawals,
  passEntryClaims,
  passPurchases,
  paymentAttempts,
  workspaceReservations,
} from "../../../db/schema";
import { InvoiceCancellationService } from "../../accounting/invoice-cancellation.service";
import { ReservationCancellation } from "../../reservation/backend/reservation-cancellation.service";
import {
  ContractCancellationError,
  type WithdrawableContractFamily,
} from "../../withdrawal/withdrawable-contract";
import { isEntryPackClaimCancelledByWithdrawal } from "./entry-pack-redemption";
import { EntryPackWithdrawalContracts } from "./entry-pack-withdrawal-contracts";
import {
  decodePassWithdrawalOrderId,
  markPassWithdrawalRefund,
  paidPassAmount,
} from "./pass-withdrawal-payment";

const kind = "entry-pack" as const;
const workspaceDay = (instant: Temporal.Instant) =>
  plainDateStringSchema.make(getWorkspaceDate(instant).toString());

export class EntryPackWithdrawals extends Context.Service<
  EntryPackWithdrawals,
  WithdrawableContractFamily
>()("@deskohub-workspace/passes/EntryPackWithdrawals") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const contracts = yield* EntryPackWithdrawalContracts;
      const { db, transaction } = yield* WorkspaceDatabase;
      const reservations = yield* ReservationCancellation;
      const invoiceCancellations = yield* InvoiceCancellationService;
      return {
        kind,
        find: contracts.find,
        cancel: Effect.fn("EntryPackWithdrawals.cancel")(
          function* ({ contractId, refundAmount, refundBasis }) {
            const id = decodePassWithdrawalOrderId(contractId);
            if (Option.isNone(id)) {
              return yield* new ContractCancellationError({
                kind,
                code: "entry_pack_invalid_id",
                transient: false,
                message: "The withdrawn Entry pack id is invalid.",
              });
            }
            const [withdrawal] = yield* db
              .select({
                id: contractWithdrawals.id,
                accountId: contractWithdrawals.customerAccountId,
                submittedAt: contractWithdrawals.submittedAt,
              })
              .from(contractWithdrawals)
              .innerJoin(
                passPurchases,
                eq(passPurchases.id, contractWithdrawals.contractId)
              )
              .where(
                and(
                  eq(contractWithdrawals.contractKind, kind),
                  eq(passPurchases.id, id.value),
                  eq(passPurchases.product, kind),
                  eq(passPurchases.status, "withdrawn")
                )
              );
            if (!withdrawal) {
              return yield* new ContractCancellationError({
                kind,
                code: "entry_pack_withdrawal_missing",
                transient: false,
                message: "The Entry pack withdrawal could not be found.",
              });
            }
            const entryPackWithdrawal = {
              passId: id.value,
              submittedOn: workspaceDay(withdrawal.submittedAt),
            };
            const claims = yield* db
              .select({ reservationId: passEntryClaims.reservationId })
              .from(passEntryClaims)
              .where(isEntryPackClaimCancelledByWithdrawal(entryPackWithdrawal))
              .orderBy(
                asc(passEntryClaims.date),
                asc(passEntryClaims.reservationId)
              );
            for (const { reservationId } of claims) {
              // Commit the booking cancellation, refund mark, and claim release
              // first so a corrective document failure never rolls them back.
              const cancelled = yield* reservations.cancel({
                reservationId,
                cause: "customer_withdrawal",
                entryPackWithdrawal,
                force: true,
              });
              yield* transaction(
                Effect.gen(function* () {
                  if (cancelled.outcome === "already_cancelled") {
                    const [paid] = yield* db
                      .select({
                        attemptId: paymentAttempts.id,
                        paidValue: paymentAttempts.amountValue,
                        exponent: paymentAttempts.amountExponent,
                        currency: paymentAttempts.currency,
                      })
                      .from(workspaceReservations)
                      .innerJoin(
                        paymentAttempts,
                        eq(
                          paymentAttempts.id,
                          workspaceReservations.activePaymentAttemptId
                        )
                      )
                      .where(
                        and(
                          eq(workspaceReservations.id, reservationId),
                          eq(
                            workspaceReservations.reservationState,
                            "cancelled"
                          ),
                          eq(paymentAttempts.state, "paid")
                        )
                      );
                    if (paid) {
                      yield* markPassWithdrawalRefund(
                        paid.attemptId,
                        paidPassAmount(paid),
                        withdrawal.submittedAt
                      );
                    }
                  }
                  yield* db
                    .update(passEntryClaims)
                    .set({ status: "released" })
                    .where(
                      and(
                        eq(passEntryClaims.reservationId, reservationId),
                        eq(passEntryClaims.passId, id.value),
                        ne(passEntryClaims.status, "released")
                      )
                    );
                })
              );
            }
            // Reconcile every released post-withdrawal booking cancelled by
            // customer withdrawal (including ones whose claims were released
            // before an earlier document failure).
            const releasedWithdrawalBookings = yield* db
              .select({ reservationId: passEntryClaims.reservationId })
              .from(passEntryClaims)
              .innerJoin(
                workspaceReservations,
                eq(workspaceReservations.id, passEntryClaims.reservationId)
              )
              .where(
                and(
                  eq(passEntryClaims.passId, id.value),
                  eq(passEntryClaims.status, "released"),
                  gt(passEntryClaims.date, entryPackWithdrawal.submittedOn),
                  eq(workspaceReservations.reservationState, "cancelled"),
                  eq(
                    workspaceReservations.cancellationCause,
                    "customer_withdrawal"
                  )
                )
              )
              .orderBy(
                asc(passEntryClaims.date),
                asc(passEntryClaims.reservationId)
              );
            for (const { reservationId } of releasedWithdrawalBookings) {
              yield* invoiceCancellations.reconcileForWithdrawal({
                reservationId,
                withdrawalId: withdrawal.id,
                accountId: withdrawal.accountId,
                refundAmount: { value: 0, exponent: 2 },
                isFullWithdrawal: true,
                submittedAt: withdrawal.submittedAt,
              });
            }
            yield* invoiceCancellations.reconcileForPassWithdrawal({
              orderId: id.value,
              withdrawalId: withdrawal.id,
              accountId: withdrawal.accountId,
              refundAmount,
              isFullWithdrawal: refundBasis.kind === "full",
              submittedAt: withdrawal.submittedAt,
            });
          },
          Effect.mapError((cause) =>
            cause._tag === "ContractCancellationError"
              ? cause
              : new ContractCancellationError({
                  kind,
                  code: "entry_pack_bookings_release_failed",
                  transient: true,
                  message:
                    "The withdrawn Entry pack bookings could not be released.",
                  cause,
                })
          )
        ),
      };
    })
  );
}
