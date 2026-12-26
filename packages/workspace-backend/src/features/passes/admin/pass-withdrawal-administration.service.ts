import type { DotyposService } from "@deskohub/dotypos";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import { Context, Effect, Layer } from "effect";
import type { WorkspaceDatabase } from "../../../db/database.service";
import type { WorkspaceDatabaseAdvisoryLock } from "../../../db/postgres-advisory-lock";
import type { WithdrawalService } from "../../withdrawal/backend/withdrawal.service";
import {
  countHeldPassWithdrawals,
  listHeldPassWithdrawals,
  retryPassWithdrawal,
} from "./pass-withdrawals";

const makePassWithdrawalAdministration = Effect.gen(function* () {
  const context = yield* Effect.context<
    | DotyposService
    | WithdrawalService
    | WorkspaceDatabase
    | WorkspaceDatabaseAdvisoryLock
  >();
  return {
    countHeld: () =>
      countHeldPassWithdrawals().pipe(Effect.provideContext(context)),
    listHeld: () =>
      listHeldPassWithdrawals().pipe(Effect.provideContext(context)),
    retry: (passId: OrderId) =>
      retryPassWithdrawal(passId).pipe(Effect.provideContext(context)),
  };
});

/** Customers' pass withdrawals that are held up, and their retry by staff. */
export class PassWithdrawalAdministration extends Context.Service<
  PassWithdrawalAdministration,
  Effect.Success<typeof makePassWithdrawalAdministration>
>()("@deskohub-workspace/passes/PassWithdrawalAdministration") {
  static Default = Layer.effect(this, makePassWithdrawalAdministration);
}
