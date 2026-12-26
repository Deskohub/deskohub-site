import { DotyposService } from "@deskohub/dotypos";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import {
  and,
  eq,
  exists,
  gte,
  isNotNull,
  isNull,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { Context, Effect, Layer, Option } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "../../../db/postgres-advisory-lock";
import {
  contractWithdrawals,
  passPurchases,
  workspaceReservations,
} from "../../../db/schema";
import { WorkspaceLockSections } from "../../../db/workspace-locks";
import { AccountingDocumentSnapshots } from "../../accounting/accounting-document-snapshots";
import { InvoiceCancellationService } from "../../accounting/invoice-cancellation.service";
import {
  ContractCancellationError,
  type WithdrawableContractFamily,
} from "../../withdrawal/withdrawable-contract";
import { hasPendingPassChange } from "./pass-administration-pending";
import { passDayMoveJournal } from "./pass-day-move-journal";
import { decodePassWithdrawalOrderId } from "./pass-withdrawal-payment";
import {
  releaseUnlimitedPassDays,
  UnlimitedPassHoldsUnavailable,
} from "./unlimited-pass-holds";
import { UnlimitedPassWithdrawalContracts } from "./unlimited-pass-withdrawal-contracts";

const kind = "unlimited-pass" as const;

/**
 * Cancels the bookings a withdrawn pass still has on or after its cutoff, as
 * Dotypos shows them now, since staff may have moved a day there. Returns the
 * dates still booked, and fails while an administrator changes the pass.
 */
export const releaseWithdrawnPassDays = Effect.fn("releaseWithdrawnPassDays")(
  function* (passId: OrderId) {
    const { db } = yield* WorkspaceDatabase;
    const [purchase] = yield* db
      .select()
      .from(passPurchases)
      .where(
        and(
          eq(passPurchases.id, passId),
          eq(passPurchases.status, "withdrawn"),
          sql`not ${hasPendingPassChange(db, passId)}`
        )
      );
    if (!purchase)
      return yield* new UnlimitedPassHoldsUnavailable({ reason: "changed" });
    return yield* releaseUnlimitedPassDays(purchase);
  },
  (release, passId) =>
    release.pipe(
      WorkspaceLockSections.passPurchaseFulfillment(passId),
      WorkspaceLockSections.unlimitedPassRecovery(passId),
      Effect.timeout("30 seconds")
    )
);

export class UnlimitedPassWithdrawals extends Context.Service<
  UnlimitedPassWithdrawals,
  WithdrawableContractFamily
>()("@deskohub-workspace/passes/UnlimitedPassWithdrawals") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const contracts = yield* UnlimitedPassWithdrawalContracts;
      const database = yield* WorkspaceDatabase;
      const { db } = database;
      const dotypos = yield* DotyposService;
      const advisoryLock = yield* WorkspaceDatabaseAdvisoryLock;
      const _snapshots = yield* AccountingDocumentSnapshots;
      const invoiceCancellations = yield* InvoiceCancellationService;
      const pending = () =>
        new ContractCancellationError({
          kind,
          code: "unlimited_pass_release_pending",
          transient: false,
          message: "The withdrawn Unlimited pass still has days to release.",
        });
      return {
        kind,
        find: contracts.find,
        cancel: Effect.fn("UnlimitedPassWithdrawals.cancel")(function* ({
          contractId,
          withdrawalId,
          accountId,
          submittedAt,
          refundAmount,
          refundBasis,
        }) {
          const id = decodePassWithdrawalOrderId(contractId);
          if (Option.isNone(id)) {
            return yield* new ContractCancellationError({
              kind,
              code: "unlimited_pass_invalid_id",
              transient: false,
              message: "The withdrawn Unlimited pass id is invalid.",
            });
          }
          const moveJournal = passDayMoveJournal(db);
          const pendingMove = db
            .select({ id: moveJournal.generation })
            .from(moveJournal)
            .where(
              and(
                eq(moveJournal.reservationId, workspaceReservations.id),
                isNull(moveJournal.settledAt)
              )
            );
          const pendingDays = db
            .select({ id: workspaceReservations.id })
            .from(workspaceReservations)
            .where(
              and(
                eq(workspaceReservations.passId, passPurchases.id),
                or(
                  gte(
                    workspaceReservations.serviceDate,
                    passPurchases.accessEndsOn
                  ),
                  // Staff moved the day past the cutoff before it was released.
                  eq(workspaceReservations.reservationState, "cancelling")
                ),
                or(
                  // The release worker uses hold_expired when no provider hold was made.
                  notInArray(workspaceReservations.reservationState, [
                    "cancelled",
                    "hold_expired",
                  ]),
                  // A staged replacement or replaced source may still hold a seat.
                  exists(pendingMove)
                )
              )
            );
          const [pass] = yield* db
            .select({
              pending: sql<boolean>`(exists (${pendingDays}) or ${hasPendingPassChange(db, id.value)})`,
            })
            .from(passPurchases)
            .where(
              and(
                eq(passPurchases.id, id.value),
                eq(passPurchases.product, "unlimited"),
                eq(passPurchases.status, "withdrawn"),
                isNotNull(passPurchases.accessEndsOn)
              )
            )
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ContractCancellationError({
                    kind,
                    code: "unlimited_pass_release_check_failed",
                    transient: true,
                    message:
                      "The release of withdrawn Unlimited pass days could not be checked.",
                    cause,
                  })
              )
            );
          if (!pass) {
            return yield* new ContractCancellationError({
              kind,
              code: "unlimited_pass_release_missing",
              transient: false,
              message: "The withdrawn Unlimited pass or its cutoff is missing.",
            });
          }
          // The release job cancels these, so the customer isn't kept waiting.
          if (pass.pending) return yield* pending();
          // Only Dotypos knows whether staff moved a kept day past the cutoff.
          const unresolved = yield* releaseWithdrawnPassDays(id.value).pipe(
            Effect.provideService(WorkspaceDatabase, database),
            Effect.provideService(DotyposService, dotypos),
            Effect.provideService(WorkspaceDatabaseAdvisoryLock, advisoryLock),
            Effect.mapError(
              (cause) =>
                new ContractCancellationError({
                  kind,
                  code: "unlimited_pass_release_check_failed",
                  transient: false,
                  message:
                    "The bookings of the withdrawn Unlimited pass could not be checked.",
                  cause,
                })
            )
          );
          if (unresolved.length > 0) return yield* pending();

          const resolvedFacts =
            withdrawalId && accountId && submittedAt
              ? { withdrawalId, accountId, submittedAt }
              : yield* db
                  .select({
                    withdrawalId: contractWithdrawals.id,
                    accountId: contractWithdrawals.customerAccountId,
                    submittedAt: contractWithdrawals.submittedAt,
                  })
                  .from(contractWithdrawals)
                  .where(
                    and(
                      eq(contractWithdrawals.contractKind, kind),
                      eq(contractWithdrawals.contractId, id.value)
                    )
                  )
                  .limit(1)
                  .pipe(
                    Effect.map((rows) => rows[0] ?? null),
                    Effect.mapError(
                      (cause) =>
                        new ContractCancellationError({
                          kind,
                          code: "unlimited_pass_withdrawal_lookup_failed",
                          transient: true,
                          message:
                            "The Unlimited pass withdrawal record could not be loaded.",
                          cause,
                        })
                    )
                  );
          if (resolvedFacts) {
            yield* invoiceCancellations
              .reconcileForPassWithdrawal({
                orderId: id.value,
                withdrawalId: resolvedFacts.withdrawalId,
                accountId: resolvedFacts.accountId,
                refundAmount,
                isFullWithdrawal: refundBasis.kind === "full",
                submittedAt: resolvedFacts.submittedAt,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new ContractCancellationError({
                      kind,
                      code: `unlimited_pass_invoice_${cause.code}`,
                      transient: cause.code === "persistence_failed",
                      message: cause.message,
                      cause,
                    })
                )
              );
          }
        }),
      };
    })
  );
}
