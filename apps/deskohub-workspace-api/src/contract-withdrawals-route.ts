import { WithdrawalService } from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawal.service";
import { WorkerCacheInvalidation } from "@deskohub/workspace-backend/workers/cache-invalidation";
import { WorkerWithdrawalServiceLive } from "@deskohub/workspace-backend/workers/withdrawal-settlement-live";
import { Effect, Layer } from "effect";
import { defineSweep, schedulerCronRoute } from "./worker-routes";

const withdrawalBatchLimit = 25;

/**
 * Retries the unfinished settlement of customers' withdrawals, invoked by the
 * `workspace-contract-withdrawals` Cloud Scheduler job: the receipt, the
 * operator notice and the contract's cancellation, whichever a run couldn't
 * finish. The withdrawal layer, and with it every provider config, is built
 * per run.
 */
export const contractWithdrawalsSweep = (
  withdrawals: Layer.Layer<
    WithdrawalService,
    unknown
  > = WorkerWithdrawalServiceLive
) =>
  defineSweep({
    path: "/api/cron/workspace/contract-withdrawals",
    failureMessage: "Contract withdrawal settlement failed",
    input: () => ({ limit: withdrawalBatchLimit }),
    run: (input) =>
      Effect.flatMap(WithdrawalService, (service) =>
        service.settleDue(input)
      ).pipe(Effect.provide(Layer.merge(withdrawals, WorkerCacheInvalidation))),
  });

export const contractWithdrawalsRoute = (
  ...args: Parameters<typeof contractWithdrawalsSweep>
) => schedulerCronRoute(contractWithdrawalsSweep(...args));
