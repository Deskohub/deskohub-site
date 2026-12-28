import { runPassPurchaseReconciliation } from "@deskohub/workspace-backend/features/passes/backend/pass-purchase-reconciliation";
import { WorkerCacheInvalidation } from "@deskohub/workspace-backend/workers/cache-invalidation";
import {
  runWorkerUnlimitedRenewals,
  WorkerPassPurchaseReconciliationLive,
} from "@deskohub/workspace-backend/workers/pass-purchase-reconciliation-live";
import { Effect } from "effect";
import { defineSweep, schedulerCronRoute } from "./worker-routes";

const passPurchaseBatchLimit = 15;

type ReconciliationInput = {
  readonly now: Temporal.Instant;
  readonly limit: number;
};

const reconcileWithWorkerServices = (input: ReconciliationInput) =>
  runPassPurchaseReconciliation(input).pipe(
    Effect.provide(WorkerPassPurchaseReconciliationLive),
    Effect.tap(() => runWorkerUnlimitedRenewals(input))
  );

/**
 * The pass-purchase reconciliation, invoked by the `workspace-pass-purchases`
 * Cloud Scheduler job: it finalizes abandoned and unfulfilled pass payments,
 * resumes recoveries, and settles Unlimited releases, day moves, table moves,
 * expired Team Table holds and pass changes. Its layer, and with it every provider config, is built
 * per run.
 */
export const passPurchasesSweep = (
  reconcile: (
    input: ReconciliationInput
  ) => Effect.Effect<unknown, unknown> = reconcileWithWorkerServices
) =>
  defineSweep({
    path: "/api/cron/workspace/pass-purchases",
    failureMessage: "Pass purchase reconciliation failed",
    input: () => ({
      now: Temporal.Now.instant(),
      limit: passPurchaseBatchLimit,
    }),
    run: (input) =>
      reconcile(input).pipe(Effect.provide(WorkerCacheInvalidation)),
  });

export const passPurchasesRoute = (
  ...args: Parameters<typeof passPurchasesSweep>
) => schedulerCronRoute(passPurchasesSweep(...args));
