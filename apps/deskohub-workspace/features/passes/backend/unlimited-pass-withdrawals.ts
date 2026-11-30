import { UnlimitedPassWithdrawalContracts } from "@deskohub/workspace-backend/features/passes/backend/unlimited-pass-withdrawal-contracts";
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
import { WorkspaceDatabase } from "@/db/database.service";
import { passPurchases, workspaceReservations } from "@/db/schema";
import { AccountingDocumentSnapshots } from "@/features/accounting/backend/accounting-document-snapshots";
import {
  ContractCancellationError,
  type WithdrawableContractFamily,
} from "@/features/withdrawal/withdrawable-contract";
import type { WithdrawalAssessment } from "@/features/withdrawal/withdrawal-assessment";
import type { PlainDate } from "@/shared/utils/temporal";
import { passDayMoveJournal } from "./pass-day-move-journal";
import { decodePassWithdrawalOrderId } from "./pass-withdrawal-payment";

const kind = "unlimited-pass" as const;

type UnlimitedWithdrawalTerms = WithdrawalAssessment &
  ({ readonly withdrawable: false } | { readonly accessEndsOn: PlainDate });

export class UnlimitedPassWithdrawals extends Context.Service<
  UnlimitedPassWithdrawals,
  WithdrawableContractFamily
>()("@deskohub-workspace/passes/UnlimitedPassWithdrawals") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const contracts = yield* UnlimitedPassWithdrawalContracts;
      const { db } = yield* WorkspaceDatabase;
      const _snapshots = yield* AccountingDocumentSnapshots;
      return {
        kind,
        find: contracts.find,
        cancel: Effect.fn("UnlimitedPassWithdrawals.cancel")(function* ({
          contractId,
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
                gte(
                  workspaceReservations.serviceDate,
                  passPurchases.accessEndsOn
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
            .select({ pending: sql<boolean>`exists (${pendingDays})` })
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
          if (pass.pending) {
            return yield* new ContractCancellationError({
              kind,
              code: "unlimited_pass_release_pending",
              transient: false,
              message:
                "The withdrawn Unlimited pass still has days to release.",
            });
          }
        }),
      };
    })
  );
}
