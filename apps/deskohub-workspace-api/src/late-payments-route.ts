import { runWorkerLatePaymentReconciliation } from "@deskohub/workspace-backend/workers/late-payment-reconciliation-live";
import { schedulerCronRoute } from "./worker-routes";

/**
 * The late-payment fallback, invoked by the `workspace-late-payments` Cloud
 * Scheduler job. It queues stalled recoveries again, asks the payment
 * provider about card payments that ended unpaid, and has the bank statement
 * read for QR payments whose window closed. Its layer, and with it every
 * provider config, is built per run.
 */
export const latePaymentsRoute = (
  run: typeof runWorkerLatePaymentReconciliation = runWorkerLatePaymentReconciliation
) =>
  schedulerCronRoute({
    path: "/api/cron/workspace/late-payments",
    failureMessage: "Late payment reconciliation failed",
    input: () => ({ now: Temporal.Now.instant() }),
    run,
  });
